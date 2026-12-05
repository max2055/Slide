import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localResult, packagingStarted, runnerLease } from './runner-failover.mjs';

const session = '27cae1210a59ffd6cc4896a6';
const now = Date.parse('2026-01-01T00:00:00Z');
const status = {
  context: `slide-ci/runner-a/${session}`,
  creator: { login: 'max2055' },
  state: 'success',
  description: 'idle',
  created_at: new Date(now - 1000).toISOString(),
};

test('only a fresh status by the trusted owner may select A', () => {
  assert.equal(runnerLease([status], session, now), 'idle');
  assert.equal(runnerLease([{ ...status, description: 'busy' }, status], session, now), 'busy');
  assert.equal(runnerLease([{ ...status, description: 'offline' }, status], session, now), 'offline');
  assert.equal(runnerLease([{ ...status, creator: { login: 'contributor' } }], session, now), 'offline');
  assert.equal(runnerLease([{ ...status, state: 'pending' }], session, now), 'offline');
  assert.equal(runnerLease([status], 'wrong-session', now), 'offline');
  assert.equal(runnerLease([status], session, now + 46_000), 'offline');
});

test('a claimed job can finish, lose its lease or record a failed check', () => {
  const frontend = {
    name: 'frontend', runner_name: `slide-failover-${session}`, steps: [
      { name: 'Set up job', started_at: new Date(now).toISOString() },
    ],
  };
  assert.equal(localResult([], 'idle', 119_999), 'waiting');
  assert.equal(localResult([], 'busy', 120_000), 'unclaimed');
  assert.equal(localResult([frontend], 'busy', 120_000), 'waiting');
  assert.equal(localResult([frontend], 'offline', 10_000), 'disconnected');
  assert.equal(localResult([{ ...frontend, conclusion: 'success' }], 'offline', 10_000), 'finished');
  assert.equal(localResult([{ ...frontend, conclusion: 'failure' }], 'offline', 10_000), 'failed');
  assert.equal(localResult([{ ...frontend, steps: [{ conclusion: 'failure' }] }], 'offline', 10_000), 'failed');
});

test('only a local candidate that has not entered packaging can be replayed', () => {
  const step = { name: 'Build traceable release artifact', started_at: new Date(now).toISOString() };
  assert.equal(packagingStarted([{ name: 'release-artifact', steps: [step] }]), true);
  assert.equal(packagingStarted([{ name: 'release-artifact', steps: [{ ...step, conclusion: 'skipped' }] }]), false);
  assert.equal(packagingStarted([]), false);
});
