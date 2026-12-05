import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildApiPlan, executionRecovery, testNamePattern, verification, verifyWorkerReport } from './api-matrix-plan.mjs';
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

async function runWorker(worker, output, browserStatus, setup) {
  await setup?.imagesForWorker(worker);
  const directory = resolve(output, `worker-${worker.id}`);
  const selectors = worker.files.flatMap(file => {
    const absolute = resolve(apiRoot, file);
    return file === verification && worker.verification ?
      worker.verification.lines.map(line => `${absolute}:${line}`) : [absolute];
  });
  console.log(`API worker ${worker.id}: ${worker.files.length} files, ${worker.recoveryTests?.length ?? 0} recovery cases, ${worker.verification?.cases.length ?? 0} partitioned action verification cases, MySQL 9.6=${worker.mysql96}, Chromium=${worker.chromium}`);
  await run('bash', [wrapper, '--api-worker', ...selectors], {
    T12_OUTPUT_DIR: directory,
    T12_API_MYSQL96: worker.mysql96 ? '1' : '0',
    T12_API_CHROMIUM_STATUS: worker.chromium ? browserStatus : '',
    T12_API_RECOVERY_PATTERN: worker.recoveryTests ? testNamePattern(worker.recoveryTests) : '',
    T12_API_IMAGES_PREFETCHED: setup ? '1' : '0',
  });
  if (worker.files.length) {
    verifyWorkerReport(apiRoot, readJson(resolve(directory, 'api.json')), worker.files, worker.verification?.cases, verification);
  }
  if (worker.recoveryTests) verifyWorkerReport(apiRoot, readJson(resolve(directory, 'recovery.json')), [executionRecovery], worker.recoveryTests);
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
  const vitest = ['--filter', 'slide-api', 'exec', 'vitest', 'list'];
  const hostedSchedule = process.env.SLIDE_CI_API_SCHEDULE_FAST === '1';
  const casesPath = resolve(output, hostedSchedule ? 'case-inventory.json' : 'recovery-inventory.json');
  const recoveryFile = resolve(apiRoot, executionRecovery);
  const verificationFile = resolve(apiRoot, verification);
  const caseInventories = new Map([[recoveryFile, []]]);
  const caseEnv = { AGENT_RUN_TEST_MYSQL_PORT: '1', T04_BROWSER_TEST: '1' };
  if (hostedSchedule) {
    caseInventories.set(verificationFile, []);
    caseEnv.OPERATIONS_TEST_MYSQL_PORT = '1';
  }
  const caseOptions = hostedSchedule ? ['--includeTaskLocation'] : [];
  const setup = hostedSchedule ? startApiSetup(run, output) : null;
  try {
    await setup?.dependencies();
    await Promise.all([
      run('pnpm', [...vitest, '--filesOnly', '--json', filesPath]),
      run('pnpm', [...vitest, ...caseInventories.keys(), ...caseOptions, '--json', casesPath], caseEnv),
    ]);
    for (const entry of readJson(casesPath)) {
      const inventory = caseInventories.get(resolve(apiRoot, entry.file));
      if (!inventory) throw new Error('Unexpected file in API case discovery');
      inventory.push(entry);
    }
    const legs = buildApiPlan(apiRoot, readJson(filesPath), caseInventories.get(recoveryFile), legCount, workersPerLeg, {
      hostedSchedule,
      verificationInventory: caseInventories.get(verificationFile),
    });
    const workers = legs[leg - 1];
    writeFileSync(resolve(output, 'selection.json'), `${JSON.stringify({ leg, legCount, workers }, null, 2)}\n`);
    const browserStatus = resolve(output, 'chromium-status');
    const commands = workers.map(worker => runWorker(worker, output, browserStatus, setup));
    if (workers.some(worker => worker.chromium)) commands.push(installChromium(browserStatus));
    const results = await Promise.allSettled(commands);
    for (const result of results) {
      if (result.status === 'rejected') reportFailure(result.reason);
    }
  } catch (error) {
    reportFailure(error);
  } finally {
    if (setup) {
      for (const error of await setup.complete()) reportFailure(error);
    }
  }
}

main().catch(reportFailure);
