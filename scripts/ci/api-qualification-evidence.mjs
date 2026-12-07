import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { executionRecovery } from '../qualification/api-matrix-plan.mjs';

export const qualificationLegCount = 10;
const boundedQueueCase = 'T04 investigation workflow execution / real MySQL qualifies the real bounded queue fixture with durable collection schedules and execution context';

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

function plannedCases(workers, files) {
  const cases = [];
  for (const { requiredCases = {}, caseSelection } of workers) {
    for (const [file, names] of Object.entries(requiredCases)) {
      if (!files.includes(file)) continue;
      const occurrences = new Map();
      for (const name of names) {
        const occurrence = (occurrences.get(name) ?? 0) + 1;
        occurrences.set(name, occurrence);
        cases.push([file, name, occurrence]);
      }
    }
    if (caseSelection?.file === executionRecovery && caseSelection.names.includes(boundedQueueCase)) {
      cases.push([executionRecovery, boundedQueueCase, 1]);
    }
  }
  return cases;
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

export function apiQualificationEvidence(legs, leg, files, env = process.env) {
  if (legs.length !== qualificationLegCount || !Number.isInteger(leg) || leg < 1 || leg > legs.length) {
    throw new Error(`API qualification reuse requires all ${qualificationLegCount} legs`);
  }
  return {
    ...runIdentity(env),
    leg,
    expectedCases: qualificationDigest(plannedCases(legs.flat(), files), files),
    // Publish only after all workers have passed their report verification.
    cases: plannedCases(legs[leg - 1], files),
  };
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
  for (const [index, file] of expectedFiles.entries()) {
    const evidence = JSON.parse(readFileSync(resolve(directory, file), 'utf8'));
    if (evidence?.runId !== runId || evidence.sha !== sha || evidence.leg !== index + 1 ||
        !/^[a-f0-9]{64}$/.test(evidence.expectedCases ?? '') || !Array.isArray(evidence.cases)) {
      throw new Error(`Invalid API qualification evidence for ${file}`);
    }
    expectedCases ??= evidence.expectedCases;
    if (evidence.expectedCases !== expectedCases) throw new Error('API qualification inventories differ between legs');
    cases.push(...evidence.cases);
  }
  if (qualificationDigest(cases, files) !== expectedCases) {
    throw new Error('Executed API qualifications differ from the full case inventory');
  }
}
