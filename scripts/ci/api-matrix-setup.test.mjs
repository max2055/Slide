import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startApiSetup } from '../qualification/api-matrix-setup.mjs';

function setupFixture(t, { blockEvidence = false } = {}) {
  const output = mkdtempSync(join(tmpdir(), 'slide-api-setup-'));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const evidence = join(output, 'startup.jsonl');
  if (blockEvidence) mkdirSync(evidence);
  const calls = new Map();
  const setup = startApiSetup((command, args, _env, options) => {
    const name = [command, ...args].join(' ');
    assert.ok(options.timeoutMs > 0);
    assert.ok(!calls.has(name));
    const pending = Promise.withResolvers();
    calls.set(name, pending);
    return pending.promise;
  }, output);
  assert.deepEqual([...calls.keys()], ['docker pull mysql:8.4', 'pnpm install --frozen-lockfile']);
  const [primary, install] = calls.values();
  const stages = () => readFileSync(evidence, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { setup, calls, primary, install, stages };
}

test('API setup skips the Operations pull when no worker uses it', async t => {
  const { setup, calls, primary, install, stages } = setupFixture(t);
  const ordinary = setup.imagesForWorker({ mysql96: false });

  install.resolve();
  await setup.dependencies();
  primary.resolve();
  await ordinary;
  assert.deepEqual(await setup.complete(), []);
  assert.equal(calls.size, 2);
  assert.deepEqual(stages().map(({ stage, code }) => [stage, code]), [
    ['install-dependencies', 0], ['pull-mysql-8.4', 0],
  ]);
});

test('Operations workers share one pull while ordinary workers wait only for the primary image', async t => {
  const { setup, calls, primary, install, stages } = setupFixture(t);
  const ordinary = setup.imagesForWorker({ mysql96: false });
  const operationsWorkers = [setup.imagesForWorker({ mysql96: true }), setup.imagesForWorker({ mysql96: true })];
  assert.deepEqual([...calls.keys()], ['docker pull mysql:8.4', 'pnpm install --frozen-lockfile', 'docker pull mysql:9.6']);

  install.resolve();
  await setup.dependencies();
  primary.resolve();
  await ordinary;

  const failure = new Error('MySQL 9.6 pull failed');
  const operationsFailed = operationsWorkers.map(worker => assert.rejects(worker, failure));
  calls.get('docker pull mysql:9.6').reject(failure);
  await Promise.all(operationsFailed);
  assert.deepEqual(await setup.complete(), []);
  assert.deepEqual(stages().map(({ stage, code }) => [stage, code]), [
    ['install-dependencies', 0], ['pull-mysql-8.4', 0], ['pull-mysql-9.6', 1],
  ]);
});

test('a stage append failure preserves both the command failure and the observation failures', async t => {
  const { setup, primary, install } = setupFixture(t, { blockEvidence: true });
  const installError = new Error('pnpm install failed');
  const dependencies = assert.rejects(setup.dependencies(), error => error === installError);

  primary.resolve();
  install.reject(installError);
  await dependencies;
  const observations = await setup.complete();
  assert.deepEqual(observations.map(error => error.message), [
    'Could not record API setup stage pull-mysql-8.4 (EISDIR)',
    'Could not record API setup stage install-dependencies (EISDIR)',
  ]);
});

test('failed dependency installation and primary image pull fail their consumers', async t => {
  const { setup, primary, install } = setupFixture(t);
  const pullError = new Error('MySQL 8.4 pull failed');
  const installError = new Error('pnpm install failed');
  const dependencies = assert.rejects(setup.dependencies(), installError);
  const worker = assert.rejects(setup.imagesForWorker({ mysql96: false }), pullError);

  primary.reject(pullError);
  install.reject(installError);
  await Promise.all([dependencies, worker, setup.complete()]);
});
