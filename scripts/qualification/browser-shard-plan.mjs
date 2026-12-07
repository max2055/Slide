import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const timings = JSON.parse(readFileSync(new URL('./browser-shard-timings.json', import.meta.url), 'utf8'));
const latencyOptimized = process.env.SLIDE_CI_LATENCY_FAST === '1';
// These Audit files only use test-local browser and output state.
const independentAuditFiles = new Set([
  'max157-ui.spec.ts',
  'resource-diagnosis.spec.ts',
  'resource-metrics.spec.ts',
  'resource-search.spec.ts',
]);
const workspaceFile = 'investigation-workspace.spec.ts';
// Each pagination case creates its own Session/Investigation. Keep the
// remaining cases together on their original shared beforeAll fixture.
const workspacePagination = new Set([
  'history over 200 canonical facts loads older pages and survives reload',
  'initial snapshot between old-page HTTP read and delivery keeps canonical history',
  'reconnect snapshot between old-page HTTP read and delivery keeps canonical history',
  'more than 20 durable result versions page, remain after snapshot, and reconnect',
]);

function entries(suites, parentTitles) {
  return suites.flatMap(suite => {
    const titles = parentTitles ? [...parentTitles, suite.title] : [];
    return [
      ...(suite.specs ?? []).flatMap(spec => spec.tests.map(test => ({
        id: JSON.stringify([test.projectName, spec.id]),
        file: spec.file,
        project: test.projectName,
        titles: [...titles, spec.title],
      }))),
      ...entries(suite.suites ?? [], titles),
    ];
  });
}

function inventory(path) {
  const report = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(report.errors.length, 0, `Playwright reported collection errors in ${path}`);
  const tests = entries(report.suites);
  assert(tests.length, `No Playwright tests in ${path}`);
  assert.equal(tests.length, new Set(tests.map(test => test.id)).size, `Duplicate Playwright tests in ${path}`);
  return tests;
}

function testSelector(test) {
  assert(typeof test.project === 'string' && !/[\]\r\n›]/.test(test.project), 'Unrepresentable Playwright project');
  assert(test.titles.every(title => title.trim() === title && !/[\r\n›]/.test(title)),
    `Unrepresentable Playwright test title in ${test.file}`);
  return [`[${test.project}]`, test.file, ...test.titles].join(' › ');
}

function workspaceAssignments(tests, seconds, overhead) {
  const isolated = [];
  const shared = [];
  const measuredTests = timings.latency.workspaceTests;
  for (const test of tests) {
    const title = test.titles.join(' › ');
    const entry = { selector: testSelector(test), id: test.id, seconds: measuredTests[title] ?? 4 };
    (workspacePagination.has(title) ? isolated : shared).push(entry);
  }
  if (!isolated.length) {
    return [{ selectors: [workspaceFile], ids: tests.map(test => test.id), seconds: seconds + overhead }];
  }
  return [
    ...isolated.map(test => ({ selectors: [test.selector], ids: [test.id], seconds: test.seconds + overhead })),
    {
      selectors: shared.map(test => test.selector),
      ids: shared.map(test => test.id),
      seconds: shared.reduce((total, test) => total + test.seconds, overhead),
    },
  ].filter(group => group.selectors.length);
}

function latencyLegOrder(shards) {
  // Each hosted runner executes a pair of shards. Pair the slowest with
  // the lightest to avoid putting both of the slowest shards on one runner.
  const ordered = [...shards].sort((a, b) => b.seconds - a.seconds);
  return ordered.slice(0, ordered.length / 2)
    .flatMap((shard, index) => [shard, ordered[ordered.length - 1 - index]]);
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'plan') {
  const [suite, count, report, output] = args;
  const workers = latencyOptimized ? ['8'] : ['4', '6'];
  assert(['audit', 'workspace'].includes(suite) && workers.includes(count),
    'Expected a suite and a worker count for the selected schedule');
  const files = new Map();
  for (const test of inventory(report)) {
    const { file } = test;
    assert(/^(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/.test(file), `Unexpected Playwright test file: ${file}`);
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(test);
  }
  const overhead = suite === 'workspace' ? 6 : 1;
  const recentAudit = suite === 'audit' && process.env.SLIDE_CI_FIXTURE_FAST === '1' ? timings.recentAudit : {};
  const ranked = [...files].flatMap(([file, tests]) => {
    const seconds = (latencyOptimized ? timings.latency[suite][file] : recentAudit[file])
      ?? timings[suite][file] ?? tests.length * 2;
    if (latencyOptimized && suite === 'audit' && independentAuditFiles.has(file)) {
      return tests.map(test => ({
        selectors: [testSelector(test)],
        ids: [test.id],
        seconds: (timings.latency.auditTests[file][test.titles.join(' › ')] ?? seconds / tests.length) + overhead / tests.length,
      }));
    }
    if (latencyOptimized && suite === 'workspace' && file === workspaceFile) {
      return workspaceAssignments(tests, seconds, overhead);
    }
    return [{ selectors: [file], ids: tests.map(test => test.id), seconds: seconds + overhead }];
  });
  ranked.sort((a, b) => b.seconds - a.seconds || a.selectors[0].localeCompare(b.selectors[0], 'en'));
  const shards = Array.from({ length: Number(count) }, () => ({ seconds: 0, selectors: [], ids: [] }));
  // Tests that share fixture state stay together. Every collected test goes
  // into one shard, including new tests that have no historical timing.
  for (const { selectors, ids, seconds } of ranked) {
    const shard = shards.reduce((lightest, current) => current.seconds < lightest.seconds ? current : lightest);
    shard.selectors.push(...selectors);
    shard.ids.push(...ids);
    shard.seconds += seconds;
  }
  const orderedShards = latencyOptimized ? latencyLegOrder(shards) : shards;
  for (const [index, shard] of orderedShards.entries()) {
    assert(shard.selectors.length, `No tests assigned to ${suite} shard ${index + 1}`);
    const prefix = join(output, `shard-${index + 1}`);
    writeFileSync(`${prefix}.list`, `${shard.selectors.join('\n')}\n`);
    writeFileSync(`${prefix}.ids.json`, `${JSON.stringify(shard.ids.sort())}\n`);
    console.log(`${suite} shard ${index + 1}: ${shard.ids.length} tests using ${shard.selectors.length} selectors, estimated ${Math.round(shard.seconds)}s`);
  }
} else if (mode === 'verify') {
  const [expectedPath, actualPath] = args;
  const actual = inventory(actualPath).map(test => test.id).sort();
  const expected = JSON.parse(readFileSync(expectedPath, 'utf8'));
  assert.deepEqual(actual, expected, `Executed Playwright tests differ from the assignment in ${expectedPath}`);
} else {
  throw new Error('Expected a Playwright shard plan or report verification');
}
