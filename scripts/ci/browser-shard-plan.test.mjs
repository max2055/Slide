import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
