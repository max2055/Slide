import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const timings = JSON.parse(readFileSync(new URL('./browser-shard-timings.json', import.meta.url), 'utf8'));

function entries(suites) {
  return suites.flatMap(suite => [
    ...(suite.specs ?? []).flatMap(spec => spec.tests.map(test => ({
      id: JSON.stringify([test.projectName, spec.id]),
      file: spec.file,
    }))),
    ...entries(suite.suites ?? []),
  ]);
}

function inventory(path) {
  const report = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(report.errors.length, 0, `Playwright reported collection errors in ${path}`);
  const tests = entries(report.suites);
  assert(tests.length, `No Playwright tests in ${path}`);
  assert.equal(tests.length, new Set(tests.map(test => test.id)).size, `Duplicate Playwright tests in ${path}`);
  return tests;
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'plan') {
  const [suite, count, report, output] = args;
  assert(['audit', 'workspace'].includes(suite) && /^[46]$/.test(count), 'Expected a suite and four or six workers');
  const files = new Map();
  for (const { id, file } of inventory(report)) {
    assert(/^(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/.test(file), `Unexpected Playwright test file: ${file}`);
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(id);
  }
  const overhead = suite === 'workspace' ? 6 : 1;
  const recentAudit = suite === 'audit' && process.env.SLIDE_CI_FIXTURE_FAST === '1' ? timings.recentAudit : {};
  const ranked = [...files].map(([file, ids]) => ({
    file, ids, seconds: (recentAudit[file] ?? timings[suite][file] ?? ids.length * 2) + overhead,
  }));
  ranked.sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file, 'en'));
  const shards = Array.from({ length: Number(count) }, () => ({ seconds: 0, files: [], ids: [] }));
  // Keep each file with its existing hooks on one worker. Every discovered file
  // goes into one shard, including new files that have no historical timing.
  for (const { file, ids, seconds } of ranked) {
    const shard = shards.reduce((lightest, current) => current.seconds < lightest.seconds ? current : lightest);
    shard.files.push(file);
    shard.ids.push(...ids);
    shard.seconds += seconds;
  }
  for (const [index, shard] of shards.entries()) {
    assert(shard.files.length, `No files assigned to ${suite} shard ${index + 1}`);
    const prefix = join(output, `shard-${index + 1}`);
    writeFileSync(`${prefix}.list`, `${shard.files.join('\n')}\n`);
    writeFileSync(`${prefix}.ids.json`, `${JSON.stringify(shard.ids.sort())}\n`);
    console.log(`${suite} shard ${index + 1}: ${shard.ids.length} tests from ${shard.files.length} files, estimated ${Math.round(shard.seconds)}s`);
  }
} else if (mode === 'verify') {
  const [expectedPath, actualPath] = args;
  const actual = inventory(actualPath).map(test => test.id).sort();
  const expected = JSON.parse(readFileSync(expectedPath, 'utf8'));
  assert.deepEqual(actual, expected, `Executed Playwright tests differ from the assignment in ${expectedPath}`);
} else {
  throw new Error('Expected a Playwright shard plan or report verification');
}
