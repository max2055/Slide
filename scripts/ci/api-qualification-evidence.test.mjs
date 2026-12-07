import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  apiQualificationEvidence, expectedQualificationDigest, passedQualificationCases, qualificationInventoryLeg,
  qualificationLegCount, securityQualificationFiles, verifyApiQualificationEvidence, writeApiQualificationEvidence,
} from './api-qualification-evidence.mjs';
import { planChecks, requiredJobs } from './plan.mjs';
import { executionRecovery } from '../qualification/api-matrix-plan.mjs';

const env = { GITHUB_RUN_ID: '214', GITHUB_SHA: 'a'.repeat(40) };
const recoverySuite = 'T04 investigation workflow execution / real MySQL';
const queueTitle = 'qualifies the real bounded queue fixture with durable collection schedules and execution context';
const title = 'parameterized case with literal > character';

function fixture(t) {
  const base = mkdtempSync(resolve(tmpdir(), 'slide-api-qualification-'));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const directory = resolve(base, 'qualification-evidence');
  const files = securityQualificationFiles();
  const legs = Array.from({ length: qualificationLegCount }, () => []);
  const securityInventory = [];
  files.forEach((file, index) => {
    const makeCase = () => ({ ancestorTitles: ['Security'], title, status: 'passed' });
    legs[index % qualificationLegCount].push({ name: file, assertionResults: [makeCase(), makeCase()] });
    securityInventory.push({ file, name: `Security > ${title}` }, { file, name: `Security > ${title}` });
  });
  const recoveryInventory = [{ file: executionRecovery, name: `${recoverySuite} > ${queueTitle}` }];
  legs[1].push({ name: executionRecovery, assertionResults: [{ fullName: `${recoverySuite} ${queueTitle}`, status: 'passed' }] });
  const digest = expectedQualificationDigest(base, securityInventory, recoveryInventory, files);
  const evidence = legs.map((testResults, index) => {
    const leg = index + 1;
    const cases = passedQualificationCases(base, { success: true, testResults }, files);
    return apiQualificationEvidence(leg, cases, leg === qualificationInventoryLeg ? digest : undefined, env);
  });
  for (const item of evidence) writeApiQualificationEvidence(base, item);
  return { base, directory, evidence, files, securityInventory, recoveryInventory };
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
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /Invalid .* leg-1/);
  writeApiQualificationEvidence(base, evidence[0]);
  writeApiQualificationEvidence(base, { ...evidence[qualificationInventoryLeg - 1], expectedCases: undefined });
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /Invalid .* leg-3/);
  writeApiQualificationEvidence(base, evidence[qualificationInventoryLeg - 1]);
  rmSync(resolve(directory, 'leg-10.json'));
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /exactly 10 leg reports/);
});

test('missing, duplicated and misplaced case evidence cannot satisfy qualification coverage', t => {
  const { base, directory, evidence } = fixture(t);
  writeApiQualificationEvidence(base, { ...evidence[0], cases: evidence[0].cases.slice(1) });
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /differ from the full case inventory/);
  writeApiQualificationEvidence(base, { ...evidence[0], cases: [...evidence[0].cases, evidence[0].cases[0]] });
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /Duplicate API qualification case/);
  writeApiQualificationEvidence(base, evidence[0]);
  writeApiQualificationEvidence(base, { ...evidence[1], cases: [...evidence[1].cases, evidence[0].cases[0]] });
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /appears on multiple legs/);
  writeApiQualificationEvidence(base, evidence[1]);
  writeFileSync(resolve(directory, 'leg-1.json'), JSON.stringify(evidence[1]));
  assert.throws(() => verifyApiQualificationEvidence(directory, env), /Invalid .* leg-1/);
});

test('the designated leg requires independent discovery of the precise queue case and every security suite', t => {
  const { base, files, securityInventory, recoveryInventory } = fixture(t);
  assert.throws(() => apiQualificationEvidence(qualificationLegCount + 1, [], undefined, env), /Invalid API qualification inventory/);
  const lookalike = { ...recoveryInventory[0], name: `${recoveryInventory[0].name} with a different fixture` };
  assert.throws(() => expectedQualificationDigest(base, securityInventory, [lookalike], files), /exactly one bounded queue/);
  assert.throws(() => expectedQualificationDigest(base, securityInventory, [...recoveryInventory, ...recoveryInventory], files),
    /exactly one bounded queue/);
  assert.throws(() => expectedQualificationDigest(base, securityInventory.slice(2), recoveryInventory, files),
    /Missing API qualification cases/);
});

test('qualification receipts preserve literal title separators and come only from actual passing cases', t => {
  const { base, files } = fixture(t);
  const [file] = files;
  const testCase = { ancestorTitles: ['Security'], title, status: 'passed' };
  const result = { name: file, assertionResults: [testCase, { ...testCase, status: 'skipped' }] };
  const report = { success: true, testResults: [result] };
  assert.throws(() => passedQualificationCases(base, report, files), /did not pass every case/);
  result.assertionResults[1].status = 'passed';
  assert.deepEqual(passedQualificationCases(base, report, files), [
    [file, `Security > ${title}`, 1], [file, `Security > ${title}`, 2],
  ]);
  assert.throws(() => passedQualificationCases(base, { ...report, success: false }, files), /require a successful Vitest report/);
  const queue = { name: executionRecovery, assertionResults: [
    { fullName: `${recoverySuite} ${queueTitle}`, status: 'skipped' },
    { fullName: `${recoverySuite} ${queueTitle} lookalike`, status: 'passed' },
  ] };
  assert.deepEqual(passedQualificationCases(base, { success: true, testResults: [queue] }, files), []);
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
