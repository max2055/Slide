import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyRolloutScope, requiresRolloutCapacity, touchesRolloutCapacity } from './rollout-capacity.mjs';

const docs = 'docs/slide/development/quality-gates.md';
const css = 'frontend/src/app/styles/chat/layout.css';

test('known presentation and documentation changes can use ordinary rollout', () => {
  for (const eventName of ['pull_request', 'push']) {
    assert.equal(requiresRolloutCapacity({ eventName, paths: [docs, css, 'frontend/src/app/i18n/locales/zh-CN.ts'] }), false);
  }
});

test('scheduled, manual, release, and control runs always require capacity', () => {
  for (const eventName of ['schedule', 'workflow_dispatch', 'release', 'unknown']) {
    assert.equal(requiresRolloutCapacity({ eventName, paths: [css] }), true, eventName);
  }
  for (const options of [{ baseline: true }, { releaseCandidate: true }, { ref: 'refs/tags/v1.2.31' }]) {
    assert.equal(requiresRolloutCapacity({ eventName: 'push', paths: [css], ...options }), true);
  }
});

test('a manual benchmark can rehearse standard rollout without weakening formal candidates', () => {
  const benchmark = { eventName: 'workflow_dispatch', benchmark: true };
  assert.equal(requiresRolloutCapacity(benchmark), false);
  for (const options of [{ baseline: true }, { releaseCandidate: true }, { ref: 'refs/tags/v1.2.31' }, { eventName: 'schedule' }]) {
    assert.equal(requiresRolloutCapacity({ ...benchmark, ...options }), true);
  }
});

test('only recognized capacity inputs add the job to an otherwise scoped PR', () => {
  for (const path of [
    'apps/db-ops-api/src/investigations/list-aggregation.test.ts',
    'apps/db-ops-api/src/auth/actor-context.ts',
    'apps/db-ops-api/src/migrations/invariants.ts',
    'apps/db-ops-api/src/db-connection.ts',
    'apps/db-ops-api/sql/101_investigation.sql',
    'apps/db-ops-api/package.json',
    'pnpm-lock.yaml',
    'frontend/e2e/fixtures/investigation-server.ts',
    'scripts/qualification/t12-startup.mjs',
  ]) assert.equal(touchesRolloutCapacity([css, path]), true, path);

  assert.equal(touchesRolloutCapacity([docs, css, 'frontend/src/app/ui/views/home.ts',
    'apps/db-ops-api/src/workflows/outbox-service.ts', 'apps/db-ops-api/src/metrics/storage.ts']), false);
  assert.equal(touchesRolloutCapacity([]), false);
});

test('product dependencies and paths that cannot be classified require capacity', () => {
  for (const path of [
    'apps/db-ops-api/src/investigations/store.ts',
    'apps/db-ops-api/src/investigations/authorization.ts',
    'apps/db-ops-api/src/auth/actor-context.ts',
    'apps/db-ops-api/src/migrations/001-init.sql',
    'apps/db-ops-api/src/db-connection.ts',
    'packages/agent-core/src/session-manager.ts',
    'pnpm-lock.yaml',
    'frontend/e2e/fixtures/investigation-server.ts',
    'tests/qualification/investigation-rollout.ts',
    'scripts/qualification/run-investigation-rollout.sh',
    'docs/slide/openapi.json',
    'docs/../unknown.md',
    'frontend/src/app/styles/../../build.css',
    '.github/workflows/ci.yml',
    'new-file-with-unknown-effect',
    null,
  ]) {
    assert.equal(requiresRolloutCapacity({ eventName: 'pull_request', paths: [css, path] }), true, String(path));
    assert.equal(requiresRolloutCapacity({ eventName: 'push', paths: [path, css] }), true, String(path));
  }
  for (const paths of [undefined, [], Array(1), css]) {
    assert.equal(requiresRolloutCapacity({ eventName: 'push', paths }), true);
  }
});

test('a release package requires full-scale evidence from its own SHA', () => {
  const sha = 'a'.repeat(40);
  const check = { name: '10000 investigations / 100000 events capacity and list latency',
    status: 'passed', evidence: { seededInvestigations: 10000, seededEvents: 100000, list: { samples: 3 } } };
  const report = { status: 'passed', sourceCommit: sha, capacity: { mode: 'full', status: 'passed' }, checks: [check] };
  const routine = { ...report, capacity: { mode: 'standard', status: 'not-selected' }, checks: [] };
  assert.doesNotThrow(() => verifyRolloutScope(report, sha, true));
  assert.doesNotThrow(() => verifyRolloutScope(routine, sha, false));
  assert.throws(() => verifyRolloutScope(routine, sha, true));
  assert.throws(() => verifyRolloutScope(report, 'b'.repeat(40), true));
  assert.throws(() => verifyRolloutScope({ ...report, checks: [] }, sha, true));
  assert.throws(() => verifyRolloutScope({ ...report, checks: [{ ...check, evidence: { ...check.evidence, list: { samples: 1 } } }] }, sha, true));
});
