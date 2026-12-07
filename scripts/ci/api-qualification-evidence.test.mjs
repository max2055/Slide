import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  apiQualificationEvidence, qualificationLegCount, securityQualificationFiles, verifyApiQualificationEvidence,
  writeApiQualificationEvidence,
} from './api-qualification-evidence.mjs';
import { planChecks, requiredJobs } from './plan.mjs';
import { executionRecovery } from '../qualification/api-matrix-plan.mjs';

const env = { GITHUB_RUN_ID: '214', GITHUB_SHA: 'a'.repeat(40) };
const queueName = 'T04 investigation workflow execution / real MySQL qualifies the real bounded queue fixture with durable collection schedules and execution context';

function fixture(t) {
  const base = mkdtempSync(resolve(tmpdir(), 'slide-api-qualification-'));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const directory = resolve(base, 'qualification-evidence');
  const files = securityQualificationFiles();
  const legs = Array.from({ length: qualificationLegCount }, () => [{ requiredCases: {} }]);
  files.forEach((file, index) => {
    legs[index % qualificationLegCount][0].requiredCases[file] = ['parameterized case', 'parameterized case'];
  });
  legs[1][0].caseSelection = { file: executionRecovery, names: [queueName, 'other case in the split recovery suite'] };
  const evidence = legs.map((_, index) => apiQualificationEvidence(legs, index + 1, files, env));
  for (const item of evidence) writeApiQualificationEvidence(base, item);
  return { base, directory, evidence, legs, files };
}

test('security case ownership uses the standalone command and rejects divergent configurations', () => {
  const file = 'src/policy.test.ts';
  const prefix = 'pnpm --filter slide-api exec vitest run ';
  const api = { test: 'vitest run' };
  assert.deepEqual(securityQualificationFiles({ 'security:test': prefix + file }, api), [file]);
  assert.throws(() => securityQualificationFiles({ 'security:test': prefix }, api), /Invalid security/);
  assert.throws(() => securityQualificationFiles({ 'security:test': prefix + file + ' ' + file }, api), /Invalid security/);
  assert.throws(() => securityQualificationFiles({ 'security:test': prefix + '--config custom.ts ' + file }, api), /Invalid security/);
  assert.throws(() => securityQualificationFiles({ 'security:test': prefix + file }, { test: 'vitest run --project unit' }), /same Vitest/);
});

test('only the full set of legs from this run and commit can supply qualification evidence', t => {
  const { base, directory, evidence } = fixture(t);
  assert.doesNotThrow(() => verifyApiQualificationEvidence(directory, env));
  assert.throws(() => verifyApiQualificationEvidence(undefined, env), /Missing API qualification evidence/);
  assert.throws(() => verifyApiQualificationEvidence(directory, { ...env, GITHUB_RUN_ID: '215' }), /Invalid .* leg-1/);
  assert.throws(() => verifyApiQualificationEvidence(directory, { ...env, GITHUB_SHA: 'b'.repeat(40) }), /Invalid .* leg-1/);
  writeApiQualificationEvidence(base, { ...evidence[0], expectedCases: '0'.repeat(64) });
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /inventories differ/);
  writeApiQualificationEvidence(base, evidence[0]);
  rmSync(resolve(directory, 'leg-10.json'));
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /exactly 10 leg reports/);
});

test('missing, duplicated and misplaced case evidence cannot satisfy qualification coverage', t => {
  const { base, directory, evidence } = fixture(t);
  writeApiQualificationEvidence(base, { ...evidence[0], cases: evidence[0].cases.slice(1) });
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /differ from the full case inventory/);
  writeApiQualificationEvidence(base, evidence[0]);
  writeApiQualificationEvidence(base, { ...evidence[1], cases: [...evidence[1].cases, evidence[0].cases[0]] });
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /Duplicate API qualification case/);
  writeApiQualificationEvidence(base, evidence[1]);
  writeFileSync(resolve(directory, 'leg-1.json'), JSON.stringify(evidence[1]));
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /Invalid .* leg-1/);
});

test('a queue lookalike or a missing security suite cannot publish a leg', t => {
  const { files, legs } = fixture(t);
  assert.throws(() => apiQualificationEvidence(legs.slice(0, -1), 1, files, env), /requires all 10 legs/);
  legs[1][0].caseSelection.names = [`${queueName} with a different fixture`];
  assert.throws(() => apiQualificationEvidence(legs, 1, files, env), /Missing .*execution-recovery/);
  legs[1][0].caseSelection.names = [queueName];
  delete legs[0][0].requiredCases[files[0]];
  assert.throws(() => apiQualificationEvidence(legs, 1, files, env), /Missing API qualification cases/);
});

test('checking a release or an unpackaged candidate requires evidence and successful API jobs', t => {
  const { directory } = fixture(t);
  const gate = (plan, flags, evidence, results = {}) => {
    const needs = Object.fromEntries(Object.entries(requiredJobs(plan)).map(([job, selected]) =>
      [job, { result: selected ? 'success' : 'skipped' }]));
    return spawnSync(process.execPath, [resolve('scripts/ci/check-gate.mjs'), ...flags], {
      encoding: 'utf8',
      env: { ...process.env, ...env, CI_SELECTION: JSON.stringify(plan), CI_API_QUALIFICATION_EVIDENCE_DIR: evidence,
        CI_NEEDS: JSON.stringify({ plan: { result: 'success' }, ...needs,
          'release-artifact': { result: plan.artifact ? 'success' : 'skipped' }, ...results }) },
    });
  };
  const plan = { ...planChecks('push'), prioritizeApi: true, latencyFast: true, reuseApiQualification: true };
  assert.equal(gate(plan, ['--checks-only'], directory).status, 0);
  assert.match(gate(plan, ['--checks-only'], '').stderr, /Missing API qualification evidence/);
  assert.match(gate(plan, ['--checks-only'], directory, { 'investigation-api-qualification': { result: 'cancelled' } }).stderr,
    /investigation-api-qualification: expected success, got cancelled/);
  assert.equal(gate(plan, [], '').status, 0);
  assert.match(gate(plan, [], '', { 'release-artifact': { result: 'failure' } }).stderr,
    /release-artifact: expected success, got failure/);
  assert.match(gate({ ...plan, artifact: false }, [], '').stderr, /Missing API qualification evidence/);
  assert.equal(gate({ ...plan, artifact: false }, [], directory).status, 0);
});
