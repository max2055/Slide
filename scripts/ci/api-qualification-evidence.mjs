import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { executionRecovery, filePath } from '../qualification/api-matrix-plan.mjs';

export const qualificationLegCount = 10;
export const qualificationInventoryLeg = 3;
const recoverySuite = 'T04 investigation workflow execution / real MySQL';
const boundedQueueTitle = 'qualifies the real bounded queue fixture with durable collection schedules and execution context';
const boundedQueueCase = `${recoverySuite} ${boundedQueueTitle}`;

export function securityQualificationFiles(
  securityScripts = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).scripts,
  apiScripts = JSON.parse(readFileSync(new URL('../../apps/db-ops-api/package.json', import.meta.url), 'utf8')).scripts,
) {
  const prefix = 'pnpm --filter slide-api exec vitest run ';
  const command = securityScripts['security:test'];
  if (apiScripts.test !== 'vitest run' || !command?.startsWith(prefix)) {
    throw new Error('Security and API qualification must use the same Vitest run configuration');
  }
  const files = command.slice(prefix.length).trim().split(/\s+/);
  if (files.some(file => !/^src\/(?:[\w-]+\/)*[\w.-]+\.test\.ts$/.test(file)) || new Set(files).size !== files.length) {
    throw new Error('Invalid security qualification file list');
  }
  return files;
}

function runIdentity(env) {
  const { GITHUB_RUN_ID: runId, GITHUB_SHA: sha } = env;
  if (!/^[1-9]\d*$/.test(runId ?? '') || !/^[a-f0-9]{40}$/.test(sha ?? '')) {
    throw new Error('API qualification evidence requires a GitHub workflow run ID and commit SHA');
  }
  return { runId, sha };
}

function caseOccurrences(file, names) {
  const occurrences = new Map();
  return names.map(name => {
    const occurrence = (occurrences.get(name) ?? 0) + 1;
    occurrences.set(name, occurrence);
    return [file, name, occurrence];
  });
}

export function expectedQualificationDigest(apiRoot, securityInventory, recoveryInventory, files) {
  const expected = new Map(files.map(file => [file, []]));
  for (const { file, name } of securityInventory) {
    const path = filePath(apiRoot, file);
    if (!expected.has(path)) throw new Error(`Unexpected security qualification file: ${path}`);
    expected.get(path).push(name);
  }
  const queue = recoveryInventory.filter(({ file, name }) =>
    filePath(apiRoot, file) === executionRecovery && name === `${recoverySuite} > ${boundedQueueTitle}`);
  if (queue.length !== 1) throw new Error('Expected exactly one bounded queue case from API test discovery');
  expected.set(executionRecovery, [boundedQueueCase]);
  return qualificationDigest([...expected].flatMap(([file, names]) => caseOccurrences(file, names)), files);
}

export function passedQualificationCases(apiRoot, report, files) {
  if (report?.success !== true || !Array.isArray(report.testResults)) {
    throw new Error('API qualification cases require a successful Vitest report');
  }
  return report.testResults.flatMap(result => {
    const file = filePath(apiRoot, result.name);
    if (file === executionRecovery) {
      const passed = result.assertionResults.filter(test => test.fullName === boundedQueueCase && test.status === 'passed');
      return caseOccurrences(file, passed.map(test => test.fullName));
    }
    if (!files.includes(file)) return [];
    if (!result.assertionResults?.length || result.assertionResults.some(test => test.status !== 'passed')) {
      throw new Error(`Security qualification suite did not pass every case in ${file}`);
    }
    // Reproduce the list reporter's title separators without rewriting any
    // literal separator in the test title itself.
    return caseOccurrences(file, result.assertionResults.map(test => [...test.ancestorTitles, test.title].join(' > ')));
  });
}

function qualificationDigest(cases, files) {
  const allowed = new Set([...files, executionRecovery]);
  const seenFiles = new Set();
  const entries = new Set();
  for (const entry of cases) {
    if (!Array.isArray(entry) || entry.length !== 3) throw new Error('Invalid API qualification case');
    const [file, name, occurrence] = entry;
    if (!allowed.has(file) || typeof name !== 'string' || !name.trim() ||
        !Number.isSafeInteger(occurrence) || occurrence < 1 ||
        (file === executionRecovery && (name !== boundedQueueCase || occurrence !== 1))) {
      throw new Error('Unexpected API qualification case');
    }
    const key = JSON.stringify(entry);
    if (entries.has(key)) throw new Error('Duplicate API qualification case');
    entries.add(key);
    seenFiles.add(file);
  }
  for (const file of allowed) {
    if (!seenFiles.has(file)) throw new Error(`Missing API qualification cases for ${file}`);
  }
  return createHash('sha256').update(JSON.stringify([...entries].sort())).digest('hex');
}

function validInventory(leg, digest) {
  return leg === qualificationInventoryLeg
    ? typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)
    : digest === undefined;
}

export function apiQualificationEvidence(leg, cases, expectedCases, env = process.env) {
  if (!Number.isInteger(leg) || leg < 1 || leg > qualificationLegCount || !validInventory(leg, expectedCases)) {
    throw new Error(`Invalid API qualification inventory for leg ${leg}`);
  }
  return { ...runIdentity(env), leg, cases, expectedCases };
}

export function writeApiQualificationEvidence(base, evidence) {
  const directory = resolve(base, 'qualification-evidence');
  mkdirSync(directory, { recursive: true });
  writeFileSync(resolve(directory, `leg-${evidence.leg}.json`), `${JSON.stringify(evidence)}\n`);
}

export function verifyApiQualificationEvidence(directory, env = process.env) {
  const { runId, sha } = runIdentity(env);
  if (!directory) throw new Error('Missing API qualification evidence directory');
  const files = securityQualificationFiles();
  const expectedFiles = Array.from({ length: qualificationLegCount }, (_, index) => `leg-${index + 1}.json`);
  const actualFiles = readdirSync(directory);
  if (actualFiles.length !== expectedFiles.length || expectedFiles.some(file => !actualFiles.includes(file))) {
    throw new Error(`API qualification evidence requires exactly ${qualificationLegCount} leg reports`);
  }
  let expectedCases;
  const cases = [];
  const owners = new Map();
  for (const [index, file] of expectedFiles.entries()) {
    const evidence = JSON.parse(readFileSync(resolve(directory, file), 'utf8'));
    const leg = index + 1;
    if (evidence?.runId !== runId || evidence.sha !== sha || evidence.leg !== leg ||
        !validInventory(leg, evidence.expectedCases) || !Array.isArray(evidence.cases)) {
      throw new Error(`Invalid API qualification evidence for ${file}`);
    }
    expectedCases ??= evidence.expectedCases;
    for (const entry of evidence.cases) {
      if (!Array.isArray(entry)) throw new Error('Invalid API qualification case');
      const [suite] = entry;
      if (owners.has(suite) && owners.get(suite) !== leg) {
        throw new Error(`API qualification file appears on multiple legs: ${suite}`);
      }
      owners.set(suite, leg);
    }
    cases.push(...evidence.cases);
  }
  if (qualificationDigest(cases, files) !== expectedCases) {
    throw new Error('Executed API qualifications differ from the full case inventory');
  }
}
