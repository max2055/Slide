import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  apiQualificationEvidence, expectedQualificationDigest, passedQualificationCases, qualificationInventoryLeg,
  qualificationLegCount, securityQualificationFiles, writeApiQualificationEvidence,
} from '../ci/api-qualification-evidence.mjs';
import { budgetCaseSuites, budgetRequiredFiles, buildApiPlan, buildBudgetApiPlan, executionRecovery, schemaFixtureUses, testNamePattern, verifyWorkerReport } from './api-matrix-plan.mjs';
import { startApiSetup } from './api-matrix-setup.mjs';

const root = resolve(import.meta.dirname, '../..');
const apiRoot = resolve(root, 'apps/db-ops-api');
const wrapper = resolve(import.meta.dirname, 'run-investigation-rollout.sh');
const children = new Set();
let shutdownSignal;

function signalChild(child, signal) {
  if (child.pid) {
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

function run(command, args, extraEnv, { timeoutMs } = {}) {
  return new Promise((done, fail) => {
    if (shutdownSignal) return fail(new Error(`Received ${shutdownSignal} before starting ${command}`));
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...extraEnv }, detached: true });
    children.add(child);
    let timedOut = false;
    let killTimer;
    const timer = timeoutMs && setTimeout(() => {
      timedOut = true;
      signalChild(child, 'SIGTERM');
      killTimer = setTimeout(() => signalChild(child, 'SIGKILL'), 5_000);
    }, timeoutMs);
    child.once('error', fail);
    child.once('close', (code, signal) => {
      children.delete(child);
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (timedOut) fail(new Error(`${command} ${args[0]} exceeded ${timeoutMs}ms`));
      else if (code === 0) done();
      else fail(new Error(`${command} ${args[0]} failed (${signal ?? code})`));
    });
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdownSignal = signal;
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    for (const child of children) signalChild(child, signal);
  });
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

function reportFailure(error) {
  console.error(error.message);
  process.exitCode ||= 1;
}

async function installChromium(statusFile) {
  try {
    await run('bash', [resolve(import.meta.dirname, 'install-ci-chromium.sh')]);
    writeFileSync(statusFile, 'ready\n');
  } catch (error) {
    writeFileSync(statusFile, 'failed\n');
    throw error;
  }
}

async function runWorker(worker, output, browserStatus, setup, qualificationFiles, workerStrategy) {
  await setup?.mysqlImage();
  const directory = resolve(output, `worker-${worker.id}`);
  const caseFile = worker.caseSelection?.file ?? (worker.recoveryTests ? executionRecovery : undefined);
  const caseNames = worker.caseSelection?.names ?? worker.recoveryTests;
  const recovery = caseFile === executionRecovery;
  console.log(`API worker ${worker.id}: ${worker.files.length} files, Chromium=${worker.chromium}`);
  if (caseFile) console.log(`API worker ${worker.id}: ${caseNames.length} cases from ${caseFile}`);
  await run('bash', [wrapper, '--api-worker', ...worker.files.map(file => resolve(apiRoot, file))], {
    T12_OUTPUT_DIR: directory,
    T12_API_CHROMIUM_STATUS: worker.chromium ? browserStatus : '',
    T12_API_RECOVERY_PATTERN: recovery ? testNamePattern(caseNames) : '',
    T12_API_CASE_FILE: caseFile && !recovery ? resolve(apiRoot, caseFile) : '',
    T12_API_CASE_PATTERN: caseFile && !recovery ? testNamePattern(caseNames) : '',
    T12_API_IMAGES_PREFETCHED: setup ? '1' : '0',
    ...(process.env.SLIDE_CI_SCHEMA_EFFICIENCY === '1' ? { SLIDE_CI_SCHEMA_FIXTURE_USES: String(schemaFixtureUses(worker, workerStrategy)) } : {}),
  });
  const qualifications = [];
  if (worker.files.length) {
    const report = readJson(resolve(directory, 'api.json'));
    verifyWorkerReport(apiRoot, report, worker.files, worker.requiredCases);
    if (qualificationFiles) qualifications.push(...passedQualificationCases(apiRoot, report, qualificationFiles));
  }
  if (caseFile) {
    const report = readJson(resolve(directory, recovery ? 'recovery.json' : 'cases.json'));
    verifyWorkerReport(apiRoot, report, [caseFile], { [caseFile]: caseNames });
    if (qualificationFiles && recovery) qualifications.push(...passedQualificationCases(apiRoot, report, qualificationFiles));
  }
  return qualifications;
}

async function main() {
  const [leg, legCount] = process.argv.slice(2).map(Number);
  const workersPerLeg = Number(process.env.T12_API_WORKERS_PER_LEG ?? 2);
  if (process.argv.length !== 4 || !Number.isSafeInteger(leg) || !Number.isSafeInteger(legCount) ||
      leg < 1 || leg > legCount || legCount > 24 || ![1, 2, 3].includes(workersPerLeg)) {
    throw new Error('Usage: node scripts/qualification/run-api-matrix.mjs <leg> <leg-count>');
  }
  const base = resolve(root, process.env.T12_OUTPUT_DIR || '.qualification/t12/api-matrix');
  mkdirSync(base, { recursive: true });
  const output = mkdtempSync(resolve(base, `leg-${leg}-`));
  const filesPath = resolve(output, 'file-inventory.json');
  const budgetFast = process.env.SLIDE_CI_API_BUDGET_FAST === '1';
  const workerStrategy = process.env.CI_API_WORKER_STRATEGY ?? 'optimized';
  const reuseQualification = process.env.CI_SCOPE_REUSE_API_QUALIFICATION === '1' && process.env.CI_SCOPE_BASELINE !== '1';
  if (reuseQualification && (!budgetFast || legCount !== qualificationLegCount)) {
    throw new Error(`API qualification reuse requires the full ${qualificationLegCount}-leg API schedule`);
  }
  const qualificationFiles = reuseQualification ? securityQualificationFiles() : undefined;
  const casesPath = resolve(output, budgetFast ? 'case-inventory.json' : 'recovery-inventory.json');
  const caseFiles = budgetFast ? [...budgetCaseSuites.map(({ file }) => file), ...budgetRequiredFiles] : [executionRecovery];
  const vitest = ['--filter', 'slide-api', 'exec', 'vitest', 'list'];
  const setup = process.env.SLIDE_CI_API_SCHEDULE_FAST === '1' ? startApiSetup(run, output) : null;
  let evidence;
  try {
    await setup?.dependencies();
    const discoveryStart = performance.now();
    await Promise.all([
      run('pnpm', [...vitest, '--filesOnly', '--json', filesPath]),
      run('pnpm', [...vitest, ...caseFiles.map(file => resolve(apiRoot, file)), '--json', casesPath], {
        AGENT_RUN_TEST_MYSQL_PORT: '1', OPERATIONS_TEST_MYSQL_PORT: '1', T04_BROWSER_TEST: '1',
        ...(budgetFast ? { AUTH_TEST_MYSQL_PORT: '1', METRICS_TEST_MYSQL_PORT: '1', T08_TEST_MYSQL_PORT: '1', T11_TEST_MYSQL_PORT: '1', MAX242_TEST_MYSQL_PORT: '1', HERTZBEAT_EVENT_TEST_MYSQL_PORT: '1' } : {}),
      }),
    ]);
    console.log(`API planning inventories collected in ${Math.round(performance.now() - discoveryStart)}ms`);
    const plan = budgetFast ? buildBudgetApiPlan : buildApiPlan;
    const cases = readJson(casesPath);
    const legs = plan(apiRoot, readJson(filesPath), cases, legCount, workersPerLeg, workerStrategy);
    const workers = legs[leg - 1];
    writeFileSync(resolve(output, 'selection.json'), `${JSON.stringify({ leg, legCount, workers }, null, 2)}\n`);
    const browserStatus = resolve(output, 'chromium-status');
    const commands = workers.map(worker => runWorker(worker, output, browserStatus, setup, qualificationFiles, workerStrategy));
    if (workers.some(worker => worker.chromium)) commands.push(installChromium(browserStatus));
    // One leg collects the independent security inventory alongside its
    // workers. The other legs can execute the original plan immediately.
    const securityPath = resolve(output, 'security-case-inventory.json');
    const qualificationStart = performance.now();
    const inventory = qualificationFiles && leg === qualificationInventoryLeg
      ? run('pnpm', [...vitest, ...qualificationFiles.map(file => resolve(apiRoot, file)), '--json', securityPath])
        .then(() => {
          const digest = expectedQualificationDigest(apiRoot, readJson(securityPath), cases, qualificationFiles);
          console.log(`Independent security inventory collected and verified in ${Math.round(performance.now() - qualificationStart)}ms`);
          return digest;
        })
      : undefined;
    const [expected, ...results] = await Promise.allSettled([inventory, ...commands]);
    for (const result of [expected, ...results]) {
      if (result.status === 'rejected') reportFailure(result.reason);
    }
    if (reuseQualification && !process.exitCode) {
      evidence = apiQualificationEvidence(leg, results.flatMap(result => result.value ?? []), expected.value);
    }
  } catch (error) {
    reportFailure(error);
  } finally {
    if (setup) {
      for (const error of await setup.complete()) reportFailure(error);
    }
  }
  if (evidence && !process.exitCode) writeApiQualificationEvidence(base, evidence);
}

main().catch(reportFailure);
