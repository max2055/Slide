import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { layoutChanged, planChecks, requiredJobs, selections, validateResults } from './plan.mjs';

const selected = plan => Object.keys(plan).filter(key => plan[key]).sort();
const full = [...selections].sort();

test('main, nightly and manual candidates retain every qualification', () => {
  for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group']) {
    assert.deepEqual(selected(planChecks(event, ['docs/readme.md'])), full);
  }
});

test('documentation keeps basic checks without heavy qualification', () => {
  const plan = planChecks('pull_request', ['docs/guide.md', 'README.md', 'AGENTS.md']);
  assert.deepEqual(selected(plan), []);
  for (const job of ['backend', 'frontend', 'agent-core', 'sandbox-controller']) assert.equal(requiredJobs(plan)[job], false, job);
  assert.equal(requiredJobs(plan).security, true);
});

test('UI changes retain real browser, permissions and SQL-backed acceptance', () => {
  for (const path of ['frontend/src/app/ui/views/instances.ts', 'frontend/e2e/fixtures/server.ts', 'frontend/src/app/styles/layout.css']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), ['browser', 'code', 'integration']);
  }
});

test('metric data, quality and query-chain changes keep their end-to-end checks', () => {
  assert.deepEqual(selected(planChecks('pull_request', ['apps/db-ops-api/src/metrics/storage.ts'])), ['api', 'browser', 'code', 'integration', 'recovery']);
});

test('unclassified backend modules keep the complete candidate', () => {
  for (const path of ['apps/db-ops-api/src/new-module/code.ts', 'apps/db-ops-api/src/alert-evaluator.ts',
    'apps/db-ops-api/src/report-database-service.ts', 'apps/db-ops-api/src/__tests__/unknown.test.ts']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), full, path);
  }
});

test('generated contract JSON under docs is not treated as documentation', () => {
  for (const path of ['docs/slide/openapi.json', 'docs/slide/metrics-v2/contracts/schemas.json']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), full, path);
  }
  assert.deepEqual(selected(planChecks('pull_request', ['docs/guide.md', 'docs/slide/architecture.md'])), []);
});

test('cross-cutting, unknown, deleted and mixed paths require the full candidate', () => {
  for (const path of ['.github/workflows/ci.yml', 'scripts/ci/plan.mjs', 'tests/qualification/startup-readiness.test.ts',
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.nvmrc', 'compose.production.yaml', 'deploy/Dockerfile',
    'frontend/vite.config.ts', 'frontend/playwright.audit.config.ts', 'frontend/package.json',
    'packages/agent-core/src/loop.ts', 'apps/sandbox-controller/src/server.ts', 'apps/db-ops-api/server.ts',
    'apps/db-ops-api/sql/migrations/123.sql', 'apps/db-ops-api/src/auth/permissions.ts',
    'apps/db-ops-api/src/security/policy.ts', 'apps/db-ops-api/src/investigations/store.ts',
    'apps/db-ops-api/src/sql-executor.security.test.ts', 'frontend/src/app/ui/views/permissions.ts',
    'apps/db-ops-api/src/adapter/direct-adapter.ts', 'apps/db-ops-api/src/lifecycle/worker-startup.ts',
    'apps/db-ops-api/src/contracts/public-api.ts', 'apps/db-ops-api/src/db-connection.ts', 'new-module/code.ts']) {
    assert.deepEqual(selected(planChecks('pull_request', ['docs/guide.md', 'frontend/src/app.ts', path])), full, path);
  }
  assert.deepEqual(selected(planChecks('pull_request', [])), full);
});

test('documentation matching is anchored to complete file names', () => {
  for (const path of ['docs/x.md.ts', 'docs/x.mdx.ts', 'docs/nested/x.md.ts', 'README.md.ts', 'AGENTS.md.ts', 'CLAUDE.md.ts']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), full, path);
  }
  for (const path of ['docs/x.md', 'docs/nested/x.mdx', 'README.md', 'AGENTS.md', 'CLAUDE.md', 'LICENSE', '.planning/notes.md']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), [], path);
  }
});

test('only the two nested governance documents get the ordinary documentation plan', () => {
  const docsPlan = planChecks('pull_request', ['AGENTS.md']);
  for (const path of ['frontend/AGENTS.md', 'scripts/ci/README.md']) {
    assert.deepEqual(planChecks('pull_request', [path]), docsPlan, path);
    assert.deepEqual(selected(planChecks('pull_request', [path, 'apps/db-ops-api/src/auth/permissions.ts'])), full);
    assert.deepEqual(selected(planChecks('pull_request', [path + '.ts'])), full);
  }
  for (const path of ['scripts/ci/sub/README.md', 'apps/db-ops-api/.agents/skills/tool/SKILL.md', 'docs/contracts/x.json']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), full, path);
  }
});

test('contract JSON, unknown and shared boundaries keep their full gates', () => {
  for (const path of ['docs/contracts/x.json', 'docs/metrics-v2/contracts/x.json', 'new-module/code.ts',
    'apps/db-ops-api/src/lifecycle/worker-lease.ts', 'apps/db-ops-api/src/lifecycle/worker-recovery.test.ts']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), full, path);
  }
});

test('worker and scheduling chains keep the recovery qualification', () => {
  for (const path of ['apps/db-ops-api/src/workflows/worker-runtime.ts', 'apps/db-ops-api/src/workflows/bounded-worker.ts',
    'apps/db-ops-api/src/collection-scheduler.ts', 'apps/db-ops-api/src/report-scheduler.ts']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), ['api', 'code', 'recovery'], path);
  }
});

test('workflow modules keep the recovery qualification regardless of file name', () => {
  for (const path of ['apps/db-ops-api/src/workflows/outbox-service.ts', 'apps/db-ops-api/src/workflows/report-occurrence-store.ts',
    'apps/db-ops-api/src/workflows/report-recovery-child.ts', 'apps/db-ops-api/src/workflows/job-registry.ts',
    'apps/db-ops-api/src/workflows/delivery-store.ts', 'apps/db-ops-api/src/workflows/execution-context.ts']) {
    assert.deepEqual(selected(planChecks('pull_request', [path])), ['api', 'code', 'recovery'], path);
  }
});

function results(plan) {
  const checks = Object.fromEntries(Object.entries(requiredJobs(plan)).map(([name, wanted]) =>
    [name, { result: wanted ? 'success' : 'skipped' }]));
  return { plan: { result: 'success' }, ...checks, 'release-artifact': { result: plan.artifact ? 'success' : 'skipped' } };
}

test('the gate accepts only intentional skips and successful selected checks', () => {
  for (const plan of [planChecks('push'), planChecks('pull_request', ['docs/guide.md']), planChecks('pull_request', ['docs/x.md.ts']),
    planChecks('pull_request', ['apps/db-ops-api/src/workflows/worker-runtime.ts']), planChecks('pull_request', ['frontend/src/app.ts'])]) {
    const needs = results(plan);
    assert.doesNotThrow(() => validateResults(plan, needs));
    for (const name of Object.keys(needs)) {
      for (const status of ['failure', 'cancelled', 'skipped', 'success', undefined]) {
        if (status === needs[name].result) continue;
        assert.throws(() => validateResults(plan, { ...needs, [name]: status ? { result: status } : undefined }), undefined, `${name}: ${status}`);
      }
    }
  }
});

test('packed Agent Core and controller checks require the combined security job to succeed', () => {
  const plan = { ...planChecks('push'), packedCode: true };
  const needs = results(plan);
  assert.equal(needs['agent-core'].result, 'skipped');
  assert.equal(needs['sandbox-controller'].result, 'skipped');
  assert.doesNotThrow(() => validateResults(plan, needs));
  assert.throws(() => validateResults(plan, { ...needs, security: { result: 'failure' } }), /security: expected success/);
  assert.throws(() => validateResults({ ...plan, packedCode: false }, needs), /agent-core: expected success/);
});

test('API priority keeps exactly one browser qualification required for each full schedule', () => {
  const schedules = [
    { prioritizeApi: false, latencyFast: false, selected: 'browser-qualification-baseline' },
    { prioritizeApi: true, latencyFast: false, selected: 'browser-qualification' },
    { prioritizeApi: true, latencyFast: true, selected: 'browser-qualification-early' },
  ];
  for (const { prioritizeApi, latencyFast, selected } of schedules) {
    const plan = { ...planChecks('workflow_dispatch'), prioritizeApi, latencyFast };
    const needs = results(plan);
    assert.equal(needs[selected].result, 'success');
    for (const { selected: unselected } of schedules.filter(schedule => schedule.selected !== selected)) {
      assert.equal(needs[unselected].result, 'skipped');
      assert.throws(() => validateResults(plan, { ...needs, [unselected]: { result: 'success' } }), /browser-qualification/);
    }
    assert.doesNotThrow(() => validateResults(plan, needs));
    assert.equal(needs['rootless-sandbox-qualification'].result, 'success');
    assert.throws(() => validateResults(plan, { ...needs, [selected]: { result: 'failure' } }), /browser-qualification/);
    assert.throws(() => validateResults(plan, { ...needs, [selected]: { result: 'skipped' } }), /browser-qualification/);
    assert.throws(() => validateResults(plan, { ...needs, 'rootless-sandbox-qualification': { result: 'failure' } }), /rootless-sandbox-qualification/);
  }
  const frontend = { ...planChecks('pull_request', ['frontend/src/app.ts']), prioritizeApi: true };
  assert.equal(results(frontend)['browser-qualification'].result, 'success');
  assert.equal(results(frontend)['rootless-sandbox-qualification'].result, 'skipped');
  assert.throws(() => requiredJobs({ ...frontend, prioritizeApi: 'true' }), /Invalid priority/);
  assert.throws(() => requiredJobs({ ...frontend, prioritizeApi: false, latencyFast: true }), /Invalid CI latency schedule/);
});

test('first-wave API execution is required instead of the planned matrix for full latency runs', () => {
  const plan = { ...planChecks('push'), prioritizeApi: true, latencyFast: true, apiEarly: true };
  const needs = results(plan);
  assert.equal(needs['investigation-api-early'].result, 'success');
  assert.equal(needs['investigation-api-qualification'].result, 'skipped');
  assert.doesNotThrow(() => validateResults(plan, needs));
  assert.throws(() => validateResults(plan, { ...needs, 'investigation-api-early': { result: 'failure' } }), /investigation-api-early/);
  assert.throws(() => requiredJobs({ ...plan, latencyFast: false }), /Invalid first-wave/);
});

test('first-wave frontend and browsers replace their planned jobs without removing a release requirement', () => {
  const full = { ...planChecks('workflow_dispatch'), prioritizeApi: true, latencyFast: true, apiEarly: true };
  for (const firstWave of [false, true]) {
    const plan = { ...full, fixtureReuse: firstWave, firstWave };
    const needs = results(plan);
    assert.doesNotThrow(() => validateResults(plan, needs, false));
    for (const pair of [['frontend', 'frontend-early'], ['browser', 'browser-audit-early'],
      ['investigation-workspace-qualification', 'investigation-workspace-early']]) {
      const [selected, skipped] = firstWave ? pair.slice().reverse() : pair;
      assert.equal(needs[selected].result, 'success');
      assert.equal(needs[skipped].result, 'skipped');
      assert.throws(() => validateResults(plan, { ...needs, [selected]: { result: 'cancelled' } }, false), /expected success/);
      assert.throws(() => validateResults(plan, { ...needs, [skipped]: { result: 'success' } }, false), /expected skipped/);
    }
  }
  assert.throws(() => requiredJobs({ ...full, firstWave: true }), /Invalid first-wave frontend/);
});

test('schema and browser setup comparison preserves the full first-wave gate selection', () => {
  const measure = (enabled, reuse = true) => {
    const output = execFileSync(process.execPath, [resolve('scripts/ci/plan.mjs')], {
      env: {
        ...process.env, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '',
        CI_PACK_CODE: 'true', CI_PRIORITIZE_API: 'true', CI_LATENCY_FAST: 'true',
        CI_FIXTURE_REUSE: String(reuse), CI_SCHEMA_EFFICIENCY: String(enabled),
      },
      encoding: 'utf8',
    });
    return JSON.parse(output.split('\n').find(line => line.startsWith('selection=')).slice('selection='.length));
  };
  const baseline = measure(false);
  const optimized = measure(true);
  assert.equal(baseline.schemaEfficiency, false);
  assert.equal(optimized.schemaEfficiency, true);
  assert.equal(optimized.firstWave, true);
  assert.deepEqual(requiredJobs(optimized), requiredJobs(baseline));
  assert.doesNotThrow(() => validateResults(optimized, results(optimized)));
  for (const job of ['browser-edge-qualification', 'investigation-workspace-early', 'recovery-qualification']) {
    assert.throws(() => validateResults(optimized, { ...results(optimized), [job]: { result: 'skipped' } }), /expected success/);
  }
  assert.equal(measure(true, false).schemaEfficiency, false);
  assert.throws(() => requiredJobs({ ...optimized, fixtureReuse: false }), /Invalid CI schema and browser setup/);
});

test('full release schedules keep every gate when runtime and the short Audit leg trade places', () => {
  const measure = early => {
    const output = execFileSync(process.execPath, [resolve('scripts/ci/plan.mjs')], {
      env: {
        GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/candidate',
        CI_PACK_CODE: 'true', CI_PRIORITIZE_API: 'true', CI_LATENCY_FAST: 'true',
        CI_FIXTURE_REUSE: 'true', CI_SCHEMA_EFFICIENCY: 'true', CI_RUNTIME_UPGRADE_EARLY: String(early),
      },
      encoding: 'utf8',
    });
    return JSON.parse(output.split('\n')[0].slice('selection='.length));
  };
  const baseline = measure(false);
  const optimized = measure(true);
  assert.equal(baseline.runtimeUpgradeEarly, false);
  assert.deepEqual(optimized, { ...baseline, runtimeUpgradeEarly: true });
  for (const key of ['firstWave', 'rolloutCapacity', 'reuseApiQualification', 'artifact']) assert.equal(optimized[key], true, key);
  const expected = requiredJobs(baseline);
  assert.equal(expected.browser, false);
  assert.equal(expected['browser-runtime-upgrade'], false);
  assert.deepEqual(requiredJobs(optimized), { ...expected, browser: true, 'browser-runtime-upgrade': true });
  for (const job of ['browser-runtime-upgrade', 'browser', 'browser-audit-early', 'browser-qualification-early']) {
    for (const includeRelease of [true, false]) {
      for (const result of ['skipped', 'failure', 'cancelled']) {
        assert.throws(() => validateResults(optimized, { ...results(optimized), [job]: { result } }, includeRelease), /expected success/);
      }
    }
  }
  assert.throws(() => requiredJobs({ ...optimized, firstWave: false }), /Invalid first-wave runtime/);
});

test('the gate rejects a skipped recovery qualification the selector requires', () => {
  for (const path of ['apps/db-ops-api/src/workflows/outbox-service.ts', 'apps/db-ops-api/src/workflows/report-occurrence-store.ts',
    'apps/db-ops-api/src/new-module/code.ts']) {
    const plan = planChecks('pull_request', [path]), needs = results(plan);
    assert.equal(requiredJobs(plan)['recovery-qualification'], true, path);
    needs['recovery-qualification'] = { result: 'skipped' };
    assert.throws(() => validateResults(plan, needs), /recovery-qualification/, path);
  }
});

test('invalid or inconsistent selection cannot approve a candidate', () => {
  assert.throws(() => requiredJobs({}));
  const plan = planChecks('pull_request', ['docs/guide.md']);
  assert.throws(() => requiredJobs({ ...plan, api: 'true' }));
  assert.throws(() => requiredJobs({ ...plan, rollout: true }));
  assert.throws(() => requiredJobs({ ...plan, integration: true }));
});

test('release precheck validates every check before a package is built', () => {
  const plan = planChecks('push'), needs = results(plan);
  delete needs['release-artifact'];
  assert.doesNotThrow(() => validateResults(plan, needs, false));
  assert.throws(() => validateResults(plan, needs));
  needs['investigation-api-qualification'].result = 'failure';
  assert.throws(() => validateResults(plan, needs, false));
});

test('the final gate CLI validates the release state on both candidate paths', () => {
  const gate = (plan, needs, ...args) => execFileSync(process.execPath, [resolve('scripts/ci/check-gate.mjs'), ...args], {
    env: { ...process.env, CI_SELECTION: JSON.stringify(plan), CI_NEEDS: JSON.stringify(needs) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const docs = planChecks('pull_request', ['docs/guide.md']);
  const docsNeeds = results(docs);
  assert.doesNotThrow(() => gate(docs, docsNeeds));
  assert.throws(() => gate(docs, { ...docsNeeds, security: { result: 'failure' } }), /security: expected success, got failure/);
  assert.throws(() => gate(docs, { ...docsNeeds, 'release-artifact': { result: 'success' } }), /release-artifact: expected skipped/);

  const release = planChecks('push');
  const releaseNeeds = results(release);
  delete releaseNeeds['release-artifact'];
  assert.doesNotThrow(() => gate(release, releaseNeeds, '--checks-only'));
  assert.throws(() => gate(release, releaseNeeds), /release-artifact: expected success, got missing/);
  assert.throws(() => gate(release, { ...releaseNeeds, 'release-artifact': { result: 'skipped' } }), /release-artifact: expected success, got skipped/);
});

test('CLI handles deletion, renaming and filenames containing newlines using the full PR range', () => {
  const cwd = mkdtempSync(resolve(tmpdir(), 'slide-ci-plan-'));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git('init', '-q'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'user.name', 'CI test');
    writeFileSync(resolve(cwd, 'old\ncode.ts'), 'code'); git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    mkdirSync(resolve(cwd, 'frontend'));
    git('mv', 'old\ncode.ts', 'frontend/AGENTS.md');
    git('add', '.'); git('commit', '-qm', 'head');
    const event = resolve(cwd, 'event.json'), output = resolve(cwd, 'output');
    writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: git('rev-parse', 'HEAD') } } }));
    execFileSync(process.execPath, [resolve('scripts/ci/plan.mjs')], { cwd, env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '' } });
    assert.match(readFileSync(output, 'utf8'), /rollout=true/);
    writeFileSync(event, JSON.stringify({ pull_request: {} }));
    assert.throws(() => execFileSync(process.execPath, [resolve('scripts/ci/plan.mjs')], { cwd, env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: '' }, stdio: 'pipe' }));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('only a declaration-only chat stylesheet PR selects the three desktop browser checks with frontend and security', () => {
  const cwd = mkdtempSync(resolve(tmpdir(), 'slide-chat-style-pr-'));
  const css = 'frontend/src/app/styles/chat/text.css';
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    git('config', 'user.email', 'ci@example.invalid');
    git('config', 'user.name', 'CI test');
    mkdirSync(resolve(cwd, 'frontend/src/app/styles/chat'), { recursive: true });
    const original = '.chat-text {\n  line-height: 1.5;\n}\n';
    writeFileSync(resolve(cwd, css), original);
    git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    function select(content, { baseline = false, extra } = {}) {
      git('reset', '--hard', base);
      writeFileSync(resolve(cwd, css), content);
      if (extra) writeFileSync(resolve(cwd, extra), '');
      git('add', '.'); git('commit', '-qm', 'candidate');
      const event = resolve(cwd, '.git/event.json');
      writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: git('rev-parse', 'HEAD') } } }));
      const out = execFileSync(process.execPath, [resolve('scripts/ci/plan.mjs')], { cwd, encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event,
          GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '', CI_SCOPE_BASELINE: baseline ? '1' : '', CI_PACK_CODE: 'true' } });
      return JSON.parse(out.split('\n')[0].slice('selection='.length));
    }
    const change = original.replace('1.5', '1.6');
    const page = select(change);
    assert.equal(page.pageStyleOnly, true);
    assert.deepEqual(Object.entries(requiredJobs(page)).filter(([, enabled]) => enabled).map(([job]) => job), ['frontend', 'security']);
    assert.doesNotThrow(() => validateResults(page, results(page)));
    assert.throws(() => validateResults(page, { ...results(page), frontend: { result: 'skipped' } }), /frontend/);
    for (const plan of [select(change, { baseline: true }), select(change.replace('.chat-text', 'body')), select(change.replace('}', '  display: none;\n}')),
      select(original + '@import "layout.css";\n'), select(change, { extra: 'pnpm-lock.yaml' })]) {
      assert.ok(!plan.pageStyleOnly);
      assert.equal(plan.browser, true);
      assert.equal(plan.integration, true);
      assert.equal(requiredJobs(plan).backend, true);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('inline Lit layouts include the extended desktop matrix', () => {
  for (const file of ['frontend/src/app/ui/components/resource-metrics-table.ts', 'frontend/src/app/ui/views/instance-detail.ts',
    'frontend/src/app/styles/layout.css', 'frontend/src/components/stat-card.ts']) assert.equal(layoutChanged([file]), true, file);
  assert.equal(layoutChanged(['apps/db-ops-api/src/investigations/store.ts']), false);
});
