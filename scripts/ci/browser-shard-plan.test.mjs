import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const planner = fileURLToPath(new URL('../qualification/browser-shard-plan.mjs', import.meta.url));
const wrapper = fileURLToPath(new URL('../qualification/run-browser-shards.sh', import.meta.url));
const spec = (file, title) => ({ file, title, id: `${file}:${title}`, tests: [{ projectName: 'chromium' }] });
const fileSuite = (file, ...titles) => ({ title: file, specs: titles.map(title => spec(file, title)) });
const testId = ({ id }) => JSON.stringify(['chromium', id]);
const extraFiles = Array.from({ length: 7 }, (_, index) => fileSuite(`extra-${index}.spec.ts`, 'assigned'));

function plan(t, suite, suites, count, fast) {
  const dir = mkdtempSync(join(tmpdir(), 'slide-browser-plan-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const report = join(dir, 'report.json');
  writeFileSync(report, JSON.stringify({ errors: [], suites }));
  const result = spawnSync(process.execPath, [planner, 'plan', suite, String(count), report, dir], {
    encoding: 'utf8',
    env: { ...process.env, SLIDE_CI_LATENCY_FAST: fast ? '1' : '' },
  });
  assert.equal(result.status, 0, result.stderr);
  const shards = Array.from({ length: count }, (_, index) => {
    const prefix = join(dir, `shard-${index + 1}`);
    return {
      selectors: readFileSync(`${prefix}.list`, 'utf8').trimEnd().split('\n'),
      ids: JSON.parse(readFileSync(`${prefix}.ids.json`, 'utf8')),
      idsFile: `${prefix}.ids.json`,
    };
  });
  return { report, shards };
}

test('optimized Audit selectors preserve nested titles, projects and all file inventory', t => {
  const heavy = 'resource-metrics.spec.ts';
  const independent = spec(heavy, 'first');
  const nested = spec(heavy, 'second > literal');
  const suites = [{ title: heavy, specs: [independent], suites: [{ title: 'group', specs: [nested] }] }, ...extraFiles];
  const allIds = [independent, nested, ...extraFiles.flatMap(suite => suite.specs)].map(testId).sort();
  const { report, shards } = plan(t, 'audit', suites, 8, true);
  assert.deepEqual(shards.flatMap(shard => shard.ids).sort(), allIds);
  const selectors = shards.flatMap(shard => shard.selectors);
  assert(selectors.includes(`[chromium] › ${heavy} › first`));
  assert(selectors.includes(`[chromium] › ${heavy} › group › second > literal`));
  assert(!selectors.includes(heavy));
  const wrongReport = spawnSync(process.execPath, [planner, 'verify', shards[0].idsFile, report], { encoding: 'utf8' });
  assert.equal(wrongReport.status, 1);
  assert.match(wrongReport.stderr, /Executed Playwright tests differ/);

  const baseline = plan(t, 'audit', suites, 6, false).shards;
  assert.deepEqual(baseline.flatMap(shard => shard.ids).sort(), allIds);
  assert(baseline.some(shard => shard.selectors.includes(heavy)));
  assert(baseline.every(shard => shard.selectors.every(selector => !selector.includes('›'))));
});

test('optimized Workspace keeps shared fixture cases together and isolates only named pagination cases', t => {
  const workspace = fileSuite('investigation-workspace.spec.ts', 'shared fixture one', 'shared fixture two',
    'history over 200 canonical facts loads older pages and survives reload',
    'more than 20 durable result versions page, remain after snapshot, and reconnect');
  const suites = [workspace, ...extraFiles];
  const { shards } = plan(t, 'workspace', suites, 8, true);
  assert.deepEqual(shards.flatMap(shard => shard.ids).sort(), suites.flatMap(suite => suite.specs).map(testId).sort());
  const [first, second, history, versions] = workspace.specs.map(item => shards.find(shard => shard.ids.includes(testId(item))));
  assert.equal(first, second);
  assert.equal(new Set([first, history, versions]).size, 3);
});

test('optimized Workspace rejects missing or shared MySQL ports before launching tests', () => {
  for (const secondPort of ['', '3306']) {
    const result = spawnSync('bash', [wrapper, 'workspace', '2'], {
      encoding: 'utf8',
      env: { ...process.env, SLIDE_CI_LATENCY_FAST: '1', T06_TEST_MYSQL_PORT: '3306', WORKSPACE_SECOND_MYSQL_PORT: secondPort },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /two distinct MySQL ports/);
  }
});

function workspaceHarness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'slide-workspace-plan-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const source = fileURLToPath(new URL('../..', import.meta.url));
  const prepare = 'scripts/ci/prepare-workspace-fixtures.sh';
  const runBrowser = 'scripts/qualification/run-browser-shards.sh';
  for (const directory of ['bin', 'scripts/ci', 'scripts/qualification']) mkdirSync(join(dir, directory), { recursive: true });
  for (const script of [prepare, runBrowser, 'scripts/qualification/install-ci-chromium.sh',
    'scripts/qualification/browser-shard-plan.mjs', 'scripts/qualification/browser-shard-timings.json']) {
    copyFileSync(join(source, script), join(dir, script));
  }

  const inventory = join(dir, 'inventory.json');
  const githubEnv = join(dir, 'github.env');
  const trace = join(dir, 'trace.jsonl');
  const suites = [...extraFiles, fileSuite('extra-7.spec.ts', 'assigned')];
  writeFileSync(inventory, JSON.stringify({ errors: [], suites }));
  writeFileSync(githubEnv, '');
  writeFileSync(join(dir, 'bin/pnpm'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const testList = args.find(arg => arg.startsWith('--test-list='));
let phase = 'probe';
if (args.includes('--list')) phase = 'collect';
else if (testList) phase = 'run';
else if (args.includes('chromium')) phase = 'chromium';
else if (args.includes('--frozen-lockfile')) phase = 'install';
fs.appendFileSync(process.env.STUB_TRACE, JSON.stringify({
  phase, mysql: process.env.T06_TEST_MYSQL_PORT, vite: process.env.QUALIFICATION_VITE_CACHE_DIR,
}) + '\\n');
if (phase === process.env.STUB_WORKSPACE_FAIL) {
  console.error('fixture failure: ' + phase);
  process.exit(23);
}
if (phase !== 'collect' && phase !== 'run') process.exit(0);
const inventory = JSON.parse(fs.readFileSync(process.env.STUB_INVENTORY, 'utf8'));
if (phase === 'run' && process.env.STUB_WRONG_REPORT !== '1') {
  const files = fs.readFileSync(testList.slice('--test-list='.length), 'utf8').trim().split('\\n');
  inventory.suites = inventory.suites.filter(suite => files.includes(suite.title));
}
const output = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE;
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(inventory));
`, { mode: 0o755 });
  writeFileSync(join(dir, 'bin/docker'), `#!/usr/bin/env bash
case "$1" in
  run) if [[ "$STUB_WORKSPACE_FAIL" == database ]]; then echo 'fixture failure: database' >&2; exit 23; fi ;;
  port) if [[ "$2" == *-2 ]]; then echo 127.0.0.1:13306; else echo 127.0.0.1:3306; fi ;;
esac
`, { mode: 0o755 });
  const run = (script, args, overrides = {}) => {
    writeFileSync(trace, '');
    const result = spawnSync('bash', [script, ...args], {
      cwd: dir, encoding: 'utf8',
      env: {
        ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        RUNNER_TEMP: dir, GITHUB_ENV: githubEnv, STUB_TRACE: trace, STUB_INVENTORY: inventory,
        SLIDE_CI_LATENCY_FAST: '1', SLIDE_CI_SCHEMA_EFFICIENCY: '1', WORKSPACE_BROWSER_PLAN_DIR: '',
        WORKSPACE_MYSQL_CONTAINER: 'owned-workspace', WORKSPACE_MYSQL_PASSWORD: 'disposable',
        T06_TEST_MYSQL_PORT: '3306', WORKSPACE_SECOND_MYSQL_PORT: '13306', ...overrides,
      },
    });
    const events = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { ...result, events };
  };
  return { dir, githubEnv, prepare, runBrowser, run };
}

test('Workspace runs use the prepared inventory and still verify each independent shard report', t => {
  const { githubEnv, prepare, runBrowser, run } = workspaceHarness(t);
  const ready = run(prepare, []);
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(ready.events.filter(entry => entry.phase === 'collect').length, 1);
  const planDir = readFileSync(githubEnv, 'utf8').match(/^WORKSPACE_BROWSER_PLAN_DIR=(.+)$/m)?.[1];
  assert(planDir);
  const env = { WORKSPACE_BROWSER_PLAN_DIR: planDir };
  const executed = run(runBrowser, ['workspace', '2'], env);
  assert.equal(executed.status, 0, executed.stderr);
  assert.deepEqual(executed.events.map(entry => entry.phase), ['run', 'run']);
  assert.deepEqual(executed.events.map(entry => entry.mysql).sort(), ['13306', '3306']);
  assert.equal(new Set(executed.events.map(entry => entry.vite)).size, 2);

  const mismatched = run(runBrowser, ['workspace', '2'], { ...env, STUB_WRONG_REPORT: '1' });
  assert.equal(mismatched.status, 1);
  assert.match(mismatched.stderr, /Executed Playwright tests differ/);
  const missing = run(runBrowser, ['workspace', '2']);
  assert.equal(missing.status, 2);
  assert.deepEqual(missing.events, []);

  const baseline = run(runBrowser, ['workspace', '2'], { ...env, SLIDE_CI_SCHEMA_EFFICIENCY: '' });
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.deepEqual(baseline.events.map(entry => entry.phase), ['collect', 'run', 'run']);
});

test('Workspace preparation propagates collection, browser and database failures without publishing a plan', t => {
  const { dir, githubEnv, prepare, run } = workspaceHarness(t);
  for (const phase of ['collect', 'chromium', 'database']) {
    writeFileSync(githubEnv, '');
    const failed = run(prepare, [], { STUB_WORKSPACE_FAIL: phase });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout + failed.stderr, new RegExp(`fixture failure: ${phase}`));
    assert.doesNotMatch(readFileSync(githubEnv, 'utf8'), /^WORKSPACE_BROWSER_PLAN_DIR=/m);
    assert(!readdirSync(dir).some(item => item.startsWith('slide-workspace-browser-plan.')));
  }
});
