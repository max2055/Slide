import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
function harness(work) {
  const directory = mkdtempSync(resolve(tmpdir(), 'slide-ci-modes-'));
  const trace = resolve(directory, 'trace');
  writeFileSync(trace, '');
  const stubs = {
    docker: `#!/bin/sh
printf "docker %s\\n" "$*" >> "$CI_TRACE"
case "$1" in
  port)
    case "$2" in
      *-workflow) echo 127.0.0.1:33307 ;;
      *-composition) echo 127.0.0.1:33308 ;;
      *) echo 127.0.0.1:33306 ;;
    esac ;;
  create)
    while [ "$#" -gt 0 ] && [ "$1" != --publish ]; do shift; done
    if [ "$#" -gt 1 ]; then printf '%064d\\n' "\${2%%:*}"; fi ;;
  inspect)
    case "$3" in
      *slide.ci.browser*) printf '%s-%s\\n' "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" ;;
      *) echo '{"status":"running","running":true,"oomKilled":false,"exitCode":0,"memoryBytes":805306368}' ;;
    esac ;;
  rm) exit "\${CI_STUB_CLEANUP_EXIT:-0}" ;;
esac
`,
    node: `#!/bin/sh
if [ "$1" = "scripts/qualification/t12-startup.mjs" ] && [ "$2" = "wait-for-mysql" ]; then
  printf 'MySQL readiness port=%s\\n' "$4" >> "$CI_TRACE"
  exit 0
fi
exec "$CI_REAL_NODE" "$@"
`,
    pnpm: `#!/bin/sh
printf "pnpm %s\\n" "$*" >> "$CI_TRACE"
case "$*" in
  *"exec node -e"*|*"exec node --input-type=module -e"*|*"t12-startup.mjs probe "*) exit 0 ;;
  *"bootstrap-http.acceptance.ts invalid-config")
    printf 'bootstrap invalid port=%s tmp=%s\\n' "$BOOTSTRAP_TEST_MYSQL_PORT" "$TMPDIR" >> "$CI_TRACE"
    exit "\${CI_STUB_INVALID_BOOTSTRAP_EXIT:-0}" ;;
  *"bootstrap-http.acceptance.ts fresh-install")
    printf 'bootstrap fresh port=%s tmp=%s\\n' "$BOOTSTRAP_TEST_MYSQL_PORT" "$TMPDIR" >> "$CI_TRACE"
    exit "\${CI_STUB_FRESH_BOOTSTRAP_EXIT:-0}" ;;
  *"playwright.edge-ci.config.ts"*|*"playwright.instance-query.config.ts"*)
    printf 'Edge fixture managed=%s db=%s t06=%s query=%s json=%s frontend=%s cache=%s %s\\n' \
      "$PLAYWRIGHT_MANAGED_ENV" "$DB_PORT" "$T06_TEST_MYSQL_PORT" "$MAX163_TEST_MYSQL_PORT" \
      "$PLAYWRIGHT_JSON_OUTPUT_FILE" "$QUALIFICATION_FRONTEND_PORT" "$PWTEST_CACHE_DIR" "$*" >> "$CI_TRACE"
    if [ -n "$CI_STUB_BROWSER_FAIL" ]; then
      case "$*" in *"$CI_STUB_BROWSER_FAIL"*) exit 23 ;; esac
    fi ;;
  *"agent-runtime.ts mysql"*|*"bootstrap-http.acceptance.ts legacy-"*|*"sql-console-entry.spec.ts"*|*"cron-live.spec.ts"*|*"investigation-runtime.mysql.test.ts"*|*"playwright.streaming-live.config.ts"*)
    printf 'browser fixture db=%s bootstrap=%s t06=%s t11=%s pg=%s frontend=%s %s\\n' \
      "$DB_PORT" "$BOOTSTRAP_TEST_MYSQL_PORT" "$T06_TEST_MYSQL_PORT" "$T11_TEST_MYSQL_PORT" \
      "$QUALIFICATION_PG_PORT" "$QUALIFICATION_FRONTEND_PORT" "$*" >> "$CI_TRACE"
    if [ -n "$CI_STUB_BROWSER_FAIL" ]; then
      case "$*" in *"$CI_STUB_BROWSER_FAIL"*) exit 23 ;; esac
    fi ;;
  *"exec vitest run"*"src/monitoring/hertzbeat/events.mysql.test.ts"*|*"exec vitest run"*"src/investigations/workflow.mysql.test.ts"*|*"exec vitest run"*"src/operations/composition.mysql.test.ts"*)
    if [ -n "$V23_SOURCE_TEST_MYSQL_PORT" ]; then
      printf 'Source package port=%s %s\\n' "$V23_SOURCE_TEST_MYSQL_PORT" "$*" >> "$CI_TRACE"
    fi ;;
  "--filter slide-api test "*)
    if [ "$MAX684_ACCEPTANCE" = 1 ] && [ "$MAX684_MYSQL_HOST" = 127.0.0.1 ] &&
       [ "$MAX684_MYSQL_PORT" = 33306 ] && [ "$MAX684_MYSQL_USER" = root ] &&
       [ "\${MAX684_MYSQL_PASSWORD-unset}" = "" ]; then
      printf '%s\\n' 'MAX-684 required on isolated MySQL' >> "$CI_TRACE"
    fi
    if [ "$OPERATIONS_TEST_MYSQL_PORT" = "$DB_PORT" ] && [ "$OPERATIONS_TEST_MYSQL_PASSWORD" = "" ]; then
      printf 'Operations fixture %s port %s\\n' "$OPERATIONS_TEST_MYSQL_CONTAINER" "$OPERATIONS_TEST_MYSQL_PORT" >> "$CI_TRACE"
    fi ;;
esac
exit "\${CI_STUB_EXIT:-0}"
`,
  };
  stubs.sleep = '#!/bin/sh\nexit 0\n';
  stubs.certutil = '#!/bin/sh\nexit 0\n';
  for (const [name, content] of Object.entries(stubs)) {
    writeFileSync(resolve(directory, name), content); chmodSync(resolve(directory, name), 0o755);
  }
  const run = (script, args, extra = {}) => {
    writeFileSync(trace, '');
    const result = spawnSync('bash', [resolve(root, script), ...args], { cwd: root, encoding: 'utf8',
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, CI_TRACE: trace, CI_REAL_NODE: process.execPath,
        T12_OUTPUT_DIR: resolve(directory, 'reports'), GITHUB_ACTIONS: 'false', ...extra } });
    // Runtime qualification creates its own ignored log; remove only this run's file.
    const log = result.stdout?.match(/log=(\.qualification\/runtime\/[^\s]+\.log)/)?.[1];
    if (log) rmSync(resolve(root, log), { force: true });
    return { ...result, trace: readFileSync(trace, 'utf8') };
  };
  try { work(run, directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('optimized bootstrap uses two temporary MySQL services and baseline keeps one', () => harness((run, directory) => {
  const script = 'scripts/ci/prepare-browser-databases.sh';
  const env = { RUNNER_TEMP: directory, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', DB_PASSWORD: 'fixture' };
  const fast = run(script, ['bootstrap'], { ...env, SLIDE_CI_LATENCY_FAST: '1' });
  assert.equal(fast.status, 0, fast.stderr);
  assert.match(fast.trace, /--publish 3306:3306 mysql:8.4/);
  assert.match(fast.trace, /--publish 13306:3306 mysql:8.4/);
  const baseline = run(script, ['bootstrap'], { ...env, SLIDE_CI_LATENCY_FAST: '' });
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.match(baseline.trace, /--publish 3306:3306 mysql:8.4/);
  assert.doesNotMatch(baseline.trace, /--publish 13306:3306 mysql:8.4/);
}));

test('Edge preparation limits independent temporary MySQL storage to schema efficiency mode', () => harness((run, directory) => {
  const script = 'scripts/ci/prepare-browser-databases.sh';
  const env = { RUNNER_TEMP: directory, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', DB_PASSWORD: 'fixture' };
  const baseline = run(script, ['edge'], { ...env, SLIDE_CI_SCHEMA_EFFICIENCY: '' });
  assert.equal(baseline.status, 0, baseline.stderr);
  for (const port of [3306, 13306, 23306]) assert.match(baseline.trace, new RegExp(`--publish ${port}:3306 mysql:8.4`));
  assert.doesNotMatch(baseline.trace, /--publish 33306:3306|--tmpfs/);

  const optimized = run(script, ['edge'], { ...env, SLIDE_CI_SCHEMA_EFFICIENCY: '1' });
  assert.equal(optimized.status, 0, optimized.stderr);
  for (const port of [3306, 13306, 23306, 33306]) {
    assert.match(optimized.trace, new RegExp(`--tmpfs /var/lib/mysql:rw,size=512m --publish ${port}:3306 mysql:8.4`));
  }
  const cleanup = run(script, ['cleanup'], env);
  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.equal([...cleanup.trace.matchAll(/^docker rm --force --volumes [0-9]{64}$/gm)].length, 4);
}));

test('Edge process split keeps browsers, test files, database targets, caches and reports isolated', () => harness((run, directory) => {
  const script = 'scripts/ci/run-edge-qualification.sh';
  const env = {
    RUNNER_TEMP: directory, DB_PORT: '3306', PLAYWRIGHT_MANAGED_ENV: '1',
    CI_EDGE_FIXTURE_MYSQL_PORT: '23306', MAX163_TEST_MYSQL_PORT: '13306', SLIDE_CI_LATENCY_FAST: '1',
    QUALIFICATION_FRONTEND_PORT: '',
  };
  const cacheDirectories = trace => [...trace.matchAll(/^Edge fixture .* cache=(.*?) --filter /gm)]
    .map(([, cache]) => cache).sort();
  const baselineCaches = ['edge-fixture', 'edge-login', 'instance-query'].map(lane => resolve(directory, `${lane}-playwright`));
  const baseline = run(script, [], { ...env, SLIDE_CI_SCHEMA_EFFICIENCY: '' });
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.match(baseline.trace, /Edge fixture managed=0 db=3306 t06=23306 query=13306 json=\S+\/investigation\/results\.json .*investigation-workspace\.spec\.ts investigation-tls\.spec\.ts/);
  assert.equal([...baseline.trace.matchAll(/^Edge fixture /gm)].length, 3);
  assert.deepEqual(cacheDirectories(baseline.trace), baselineCaches);
  assert.match(baseline.trace, /\/login\/results\.json frontend= .*release-critical-paths\.spec\.ts/);

  const optimized = run(script, [], { ...env, SLIDE_CI_SCHEMA_EFFICIENCY: '1', CI_STUB_BROWSER_FAIL: 'investigation-tls.spec.ts' });
  assert.equal(optimized.status, 1, optimized.stderr);
  assert.match(optimized.stdout, /Edge qualification tls exit=23/);
  assert.match(optimized.trace, /Edge fixture managed=1 db=3306 .* json=\S+\/login\/results\.json frontend=15175 .*release-critical-paths\.spec\.ts/);
  assert.equal([...optimized.trace.matchAll(/frontend=15175 /g)].length, 1);
  assert.match(optimized.trace, /Edge fixture managed=0 db=3306 t06=23306 query=13306 json=\S+\/workspace\/results\.json .*investigation-workspace\.spec\.ts/);
  assert.match(optimized.trace, /Edge fixture managed=0 db=3306 t06=33306 query=13306 json=\S+\/tls\/results\.json .*investigation-tls\.spec\.ts/);
  assert.match(optimized.trace, /Edge fixture managed=1 db=3306 .*query=13306 json=\S+\/instance-query\/results\.json .*playwright\.instance-query\.config\.ts/);
  assert.equal([...optimized.trace.matchAll(/^Edge fixture /gm)].length, 4);
  assert.deepEqual(cacheDirectories(optimized.trace), [...baselineCaches, resolve(directory, 'edge-tls-playwright')].sort());

  const custom = run(script, [], { ...env, SLIDE_CI_SCHEMA_EFFICIENCY: '1', QUALIFICATION_FRONTEND_PORT: '15176' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.match(custom.trace, /\/login\/results\.json frontend=15176 .*release-critical-paths\.spec\.ts/);

  const shared = run(script, [], { ...env, SLIDE_CI_SCHEMA_EFFICIENCY: '1', CI_EDGE_TLS_MYSQL_PORT: '23306' });
  assert.equal(shared.status, 2);
  assert.equal(shared.trace, '');
}));

test('optimized bootstrap isolates both scenarios and retains the first failure', () => harness((run, directory) => {
  const script = 'scripts/qualification/run-browser-qualification.sh';
  const env = {
    RUNNER_TEMP: directory,
    SLIDE_CI_LATENCY_FAST: '1',
    BOOTSTRAP_TEST_MYSQL_PORT: '3306',
    CI_BROWSER_SECOND_MYSQL_PORT: '13306',
    CI_STUB_INVALID_BOOTSTRAP_EXIT: '7',
  };
  const result = run(script, ['bootstrap'], env);
  assert.equal(result.status, 7, result.stderr);
  assert.match(result.stdout, /Invalid configuration: exit 7; Fresh installation: exit 0/);
  const invalidScratch = result.trace.match(/^bootstrap invalid port=3306 tmp=(.+)$/m)?.[1];
  const freshScratch = result.trace.match(/^bootstrap fresh port=13306 tmp=(.+)$/m)?.[1];
  assert(invalidScratch && freshScratch);
  assert.notEqual(invalidScratch, freshScratch);
  assert(!existsSync(invalidScratch));
  assert(!existsSync(freshScratch));

  const freshFailed = run(script, ['bootstrap'], {
    ...env, CI_STUB_INVALID_BOOTSTRAP_EXIT: '0', CI_STUB_FRESH_BOOTSTRAP_EXIT: '8',
  });
  assert.equal(freshFailed.status, 8);
  assert.match(freshFailed.stdout, /Invalid configuration: exit 0; Fresh installation: exit 8/);

  const shared = run(script, ['bootstrap'], { ...env, CI_BROWSER_SECOND_MYSQL_PORT: '3306' });
  assert.equal(shared.status, 2);
  assert.equal(shared.trace, '');

  const baseline = run(script, ['bootstrap'], { ...env, SLIDE_CI_LATENCY_FAST: '', CI_STUB_INVALID_BOOTSTRAP_EXIT: '0' });
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.match(baseline.trace, /bootstrap invalid port=3306[^\n]*\npnpm [^\n]+fresh-install\nbootstrap fresh port=3306/);
}));

test('grouped browser qualification prepares one toolchain and image set, then cleans owned containers', () => harness((run, directory) => {
  const script = 'scripts/ci/prepare-browser-databases.sh';
  const env = {
    RUNNER_TEMP: directory, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', DB_PASSWORD: 'fixture',
    QUALIFICATION_PG_PASSWORD: 'test', QUALIFICATION_PG_DATABASE: 'fixture',
    SLIDE_CI_FIXTURE_REUSE: '1',
  };
  for (const [group, postgres] of [['runtime-upgrade', false], ['sql-cron-feedback', true]]) {
    const result = run(script, [group], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal([...result.trace.matchAll(/^pnpm install --frozen-lockfile$/gm)].length, 1);
    assert.equal([...result.trace.matchAll(/playwright install --only-shell chromium/g)].length, 1);
    assert.equal([...result.trace.matchAll(/^docker pull mysql:8.4$/gm)].length, 1);
    for (const port of [3306, 13306, 23306]) assert.match(result.trace, new RegExp(`--publish ${port}:3306 mysql:8.4`));
    assert.equal(result.trace.includes('--publish 15432:5432 postgres:16'), postgres);
    const cleanup = run(script, ['cleanup'], env);
    assert.equal(cleanup.status, 0, cleanup.stderr);
    assert.equal([...cleanup.trace.matchAll(/^docker rm --force --volumes [0-9]{64}$/gm)].length, postgres ? 4 : 3);
  }
  const oldSchedule = run(script, ['sql-cron-feedback'], { ...env, SLIDE_CI_FIXTURE_REUSE: '' });
  assert.equal(oldSchedule.status, 64);
  assert.equal(oldSchedule.trace, '');
}));

test('grouped browser runs preserve dedicated database targets and fail if either group fails', () => harness((run, directory) => {
  const script = 'scripts/qualification/run-browser-qualification.sh';
  const env = {
    RUNNER_TEMP: directory, SLIDE_CI_FIXTURE_REUSE: '1', CI_FULL_API: 'false',
    DB_PORT: '3306', DB_PASSWORD: 'fixture', BOOTSTRAP_TEST_MYSQL_PORT: '3306',
    CI_BROWSER_SECOND_MYSQL_PORT: '13306', CI_BROWSER_THIRD_MYSQL_PORT: '23306',
    QUALIFICATION_PG_PORT: '15432',
  };
  const runtime = run(script, ['runtime-upgrade'], { ...env, CI_STUB_BROWSER_FAIL: 'agent-runtime.ts mysql' });
  assert.equal(runtime.status, 23, runtime.stderr);
  assert.match(runtime.stdout, /Runtime: exit 23; Bootstrap upgrade: exit 0/);
  assert.match(runtime.trace, /browser fixture db=3306[^\n]*agent-runtime.ts mysql/);
  assert.match(runtime.trace, /browser fixture db=13306 bootstrap=13306[^\n]*legacy-upgrade/);
  assert.match(runtime.trace, /browser fixture db=13306 bootstrap=23306[^\n]*legacy-takeover/);

  const parallel = { ...env, CI_RUNTIME_UPGRADE_PARALLEL: '1' };
  for (const [failed, statuses] of [
    ['agent-runtime.ts mysql', /Runtime: exit 23; Bootstrap upgrade: exit 0/],
    ['legacy-upgrade', /Runtime: exit 0; Bootstrap upgrade: exit 23/],
  ]) {
    const result = run(script, ['runtime-upgrade'], { ...parallel, CI_STUB_BROWSER_FAIL: failed });
    assert.equal(result.status, 23, result.stderr);
    assert.match(result.stdout, statuses);
    assert.match(result.trace, /browser fixture db=3306[^\n]*agent-runtime.ts mysql/);
    assert.match(result.trace, /bootstrap=13306[^\n]*legacy-upgrade/);
    assert.match(result.trace, /bootstrap=23306[^\n]*legacy-takeover/);
  }

  const browser = run(script, ['sql-cron-feedback'], { ...env, CI_STUB_BROWSER_FAIL: 'playwright.streaming-live.config.ts' });
  assert.equal(browser.status, 23, browser.stderr);
  assert.match(browser.stdout, /SQL and Cron: exit 0; Feedback and streaming: exit 23/);
  assert.match(browser.trace, /browser fixture db=3306[^\n]*pg=15432 frontend=53000[^\n]*sql-console-entry.spec.ts/);
  assert.match(browser.trace, /browser fixture db=13306[^\n]*pg= frontend=53004[^\n]*cron-live.spec.ts/);
  assert.match(browser.trace, /browser fixture db=23306[^\n]*t06=23306 t11=23306 pg= [^\n]*investigation-runtime.mysql.test.ts/);
  assert.match(browser.trace, /browser fixture db=23306[^\n]*t06=23306 t11=23306 pg= [^\n]*playwright.streaming-live.config.ts/);

  const unowned = run(script, ['sql-cron-feedback'], { ...env, CI_BROWSER_THIRD_MYSQL_PORT: '13306' });
  assert.equal(unowned.status, 2);
  assert.equal(unowned.trace, '');
}));

test('rollout-only preserves capacity qualification and cleanup without repeating SQL/browser suites', () => harness(run => {
  const result = run('scripts/qualification/run-investigation-rollout.sh', ['--rollout']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.trace, /investigation-rollout\.ts/);
  assert.doesNotMatch(result.trace, /investigation-rollout\.ts --standard/);
  assert.doesNotMatch(result.trace, /vitest|playwright|slide-api test/);
  assert.match(result.trace, /docker stop/);
}));

test('ordinary CI rollout selects standard scope explicitly and the baseline restores full capacity', () => harness(run => {
  const script = 'scripts/qualification/run-investigation-rollout.sh';
  const standard = run(script, ['--rollout-standard'], { CI_SCOPE_BASELINE: '0' });
  assert.equal(standard.status, 0, standard.stderr);
  assert.match(standard.trace, /investigation-rollout\.ts --standard/);
  assert.doesNotMatch(standard.trace, /vitest|playwright|slide-api test/);
  assert.match(standard.trace, /docker stop/);

  const baseline = run(script, ['--rollout-standard'], { CI_SCOPE_BASELINE: '1' });
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.match(baseline.trace, /investigation-rollout\.ts/);
  assert.doesNotMatch(baseline.trace, /investigation-rollout\.ts --standard/);

  const invalid = run(script, ['--rollout-standard', '--unknown']);
  assert.equal(invalid.status, 64);
  assert.equal(invalid.trace, '');
}));

test('standalone API and integration modes retain their original coverage', () => harness(run => {
  const api = run('scripts/qualification/run-investigation-rollout.sh', ['--api']);
  assert.equal(api.status, 0, api.stderr);
  assert.match(api.trace, /slide-api test --maxWorkers=1/);
  assert.match(api.trace, /MAX-684 required on isolated MySQL/);
  assert.doesNotMatch(api.trace, /investigation-rollout\.ts|playwright/);
  const integration = run('scripts/qualification/run-investigation-rollout.sh', ['--integration']);
  assert.equal(integration.status, 0, integration.stderr);
  assert.match(integration.trace, /investigation-rollout\.ts/);
  assert.match(integration.trace, /vitest run src\/investigations/);
  assert.match(integration.trace, /playwright test --config playwright\.investigation\.config\.ts/);
}));

test('sharded API keeps the largest file in a dedicated self-contained exec leg', () => harness(run => {
  const shard = run('scripts/qualification/run-investigation-rollout.sh', ['--api'], { T12_API_SHARD: '3' });
  assert.equal(shard.status, 0, shard.stderr);
  assert.match(shard.trace, /slide-api test .*--shard=3\/8 --exclude \*\*\/execution-recovery\.mysql\.test\.ts/);
  assert.match(shard.trace, /MAX-684 required on isolated MySQL/);
  const starts = shard.trace.split('\n').filter(line => line.startsWith('docker run '));
  assert.equal(starts.length, 1);
  assert.match(starts[0], /--name slide-t12-\d+-\d+ .* mysql:8\.4 /);
  const container = starts[0].match(/--name (\S+)/)[1];
  assert.ok(shard.trace.includes('Operations fixture ' + container + ' port 33306'));
  const exec = run('scripts/qualification/run-investigation-rollout.sh', ['--api'], { T12_API_SHARD: 'exec' });
  assert.equal(exec.status, 0, exec.stderr);
  assert.match(exec.trace, /slide-api test .*src\/investigations\/execution-recovery\.mysql\.test\.ts/);
  assert.doesNotMatch(exec.trace, /--shard=/);
  assert.equal(exec.trace.split('\n').filter(line => line.startsWith('docker run ')).length, 1);
  assert.match(exec.trace, /docker run .* mysql:8\.4 /);
  const invalid = run('scripts/qualification/run-investigation-rollout.sh', ['--api'], { T12_API_SHARD: '9' });
  assert.equal(invalid.status, 64);
  assert.equal(invalid.trace, '');
}));

test('failed rollout propagates failure while still cleaning up its container', () => harness(run => {
  const result = run('scripts/qualification/run-investigation-rollout.sh', ['--rollout'], { CI_STUB_EXIT: '23' });
  assert.notEqual(result.status, 0);
  assert.match(result.trace, /docker stop/);
  assert.doesNotMatch(result.trace, /playwright/);
}));

test('runtime-only retains real runtime qualification while standalone mysql retains SQL suites', () => harness(run => {
  // MAX-681: this process harness supplies an explicit empty fixture password.
  const lean = run('scripts/qualification/run-agent-runtime.sh', ['--mode', 'mysql', '--runtime-only'], { DB_PASSWORD: '' });
  assert.equal(lean.status, 0, lean.stderr);
  assert.match(lean.trace, /agent-runtime\.ts mysql/);
  assert.doesNotMatch(lean.trace, /vitest/);
  const standalone = run('scripts/qualification/run-agent-runtime.sh', ['--mode', 'mysql'], { DB_PASSWORD: '' });
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.match(standalone.trace, /agent-tool-approval-execution\.mysql\.test\.ts/);
  assert.match(standalone.trace, /execution-recovery\.mysql\.test\.ts/);
  assert.equal(run('scripts/qualification/run-agent-runtime.sh', ['--runtime-only']).status, 64);
  const failed = run('scripts/qualification/run-agent-runtime.sh', ['--mode', 'mysql', '--runtime-only'], { DB_PASSWORD: '', CI_STUB_EXIT: '23' });
  assert.equal(failed.status, 23);
}));

test('rootless modes retain the disposable-host guard and reject unknown options', () => harness(run => {
  for (const args of [[], ['--runtime-only']]) {
    const result = run('scripts/qualification/run-rootless-sandbox.sh', args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Requires a disposable GitHub-hosted Linux runner/);
    assert.equal(result.trace, '');
  }
  assert.equal(run('scripts/qualification/run-rootless-sandbox.sh', ['--unknown']).status, 64);
}));

// MAX-642: the four schemas still share MigrationRunner's instance-level lock.
test('retention qualification serializes files while retaining every SQL suite', () => harness(run => {
  const result = run('scripts/qualification/run-metric-retention.sh', []);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.trace, /vitest run --no-file-parallelism/);
  for (const file of ['src/consistency-checker.mysql.test.ts', 'src/monitoring/hertzbeat/events.mysql.test.ts',
    'src/adapter/__tests__/mysql-memory-store.mysql.test.ts']) {
    assert.ok(result.trace.includes(file), file);
  }
  assert.doesNotMatch(result.trace, /--retry|--testTimeout|--hookTimeout/);
  assert.match(result.trace, /docker rm -f slide-metric-retention-/);
}));

test('retention qualification preserves test failures and fails closed on cleanup errors', () => harness(run => {
  const failed = run('scripts/qualification/run-metric-retention.sh', [], { CI_STUB_EXIT: '23', CI_STUB_CLEANUP_EXIT: '24' });
  assert.equal(failed.status, 23);
  assert.match(failed.stdout, /test_exit=23 cleanup_exit=24/);
  const cleanupFailed = run('scripts/qualification/run-metric-retention.sh', [], { CI_STUB_CLEANUP_EXIT: '24' });
  assert.equal(cleanupFailed.status, 24);
  assert.match(cleanupFailed.stdout, /test_exit=0 cleanup_exit=24/);
}));

// MAX-413: source fixtures share an instance-level migration lock across schemas.
test('source qualification serializes files and retains all source SQL suites', () => harness(run => {
  const result = run('scripts/qualification/run-v23-source.sh', []);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.trace, /vitest run --no-file-parallelism/);
  for (const file of ['src/monitoring/hertzbeat/events.mysql.test.ts', 'src/investigations/workflow.mysql.test.ts',
    'src/operations/composition.mysql.test.ts']) {
    assert.ok(result.trace.includes(file), file);
  }
  assert.equal((result.trace.match(/pnpm .*exec vitest run/g) ?? []).length, 1);
  assert.doesNotMatch(result.trace, /--retry|--testTimeout|--hookTimeout|--exclude|--testNamePattern/);
  assert.match(result.trace, /docker stop slide-v23-source-ci-/);
}));

test('source qualification propagates test failure and still cleans up its container', () => harness(run => {
  const result = run('scripts/qualification/run-v23-source.sh', [], { CI_STUB_EXIT: '23' });
  assert.equal(result.status, 23, result.stderr);
  assert.match(result.trace, /vitest run --no-file-parallelism/);
  assert.match(result.trace, /docker stop slide-v23-source-ci-/);
}));

test('fast source qualification gives each suite a distinct ready MySQL 8.4 fixture and waits for cleanup', () => harness(run => {
  const result = run('scripts/qualification/run-v23-source.sh', [], { SLIDE_CI_LATENCY_FAST: '1', CI_STUB_EXIT: '23' });
  assert.equal(result.status, 23, result.stderr);
  for (const [name, suitePath, port] of [
    ['events', 'src/monitoring/hertzbeat/events\\.mysql\\.test\\.ts', '33306'],
    ['workflow', 'src/investigations/workflow\\.mysql\\.test\\.ts', '33307'],
    ['composition', 'src/operations/composition\\.mysql\\.test\\.ts', '33308'],
  ]) {
    assert.match(result.trace, new RegExp(`MySQL readiness port=${port}`));
    assert.match(result.trace, new RegExp(`Source package port=${port} .*${suitePath}`));
    assert.match(result.trace, new RegExp(`docker run .*-${name}.* mysql:8\\.4`));
    assert.match(result.trace, new RegExp(`docker stop slide-v23-source-ci-[0-9]+-[0-9]+-${name}`));
  }
  assert.equal((result.trace.match(/pnpm .*exec vitest run/g) ?? []).length, 3);
}));
