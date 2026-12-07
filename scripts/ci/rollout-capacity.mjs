import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const presentationStyles = /^frontend\/src\/app\/styles\/(?:[\w.-]+\/)*[\w.-]+\.css$/;
const presentationTranslations = /^frontend\/src\/app\/i18n\/locales\/(?:en|zh-CN)\.ts$/;
const documentation = /^docs\/(?:[^/]+\/)*[^/]+\.mdx?$/i;
const backendCapacitySources = /^apps\/db-ops-api\/src\/(?:(?:investigations|auth|authorization|contracts|migrations|sql|adapters?)\/|(?:db-connection|query-analysis-routes)\.)/;
const capacityFixtures = /^(?:frontend\/e2e\/fixtures\/investigation-server\.ts|tests\/qualification\/investigation-rollout\.ts|scripts\/qualification\/(?:run-investigation-rollout\.sh|t12-startup\.mjs|investigation-isolation[^/]+)|scripts\/ci\/rollout-capacity(?:\.test)?\.mjs)$/;
const dependencyInputs = /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.nvmrc)$/;

// A scoped PR adds the rollout job only for paths with a known connection to
// the capacity scenario. Full candidates use the more conservative policy below.
export function touchesRolloutCapacity(paths) {
  return Array.isArray(paths) && paths.some(path => typeof path === 'string' &&
    (backendCapacitySources.test(path) || capacityFixtures.test(path) || dependencyInputs.test(path) || path.endsWith('.sql')));
}

// Use an allowlist for changes that cannot affect the SQL/HTTP capacity fixture.
// This keeps package and lockfiles, database and permission code, and new
// fixtures in scope without maintaining a list of transitive imports.
function isPresentationOrDocumentation(path) {
  if (typeof path !== 'string' || path.includes('\\') || path.includes('\0') ||
      path.split('/').some(part => part === '' || part === '.' || part === '..')) return false;
  return presentationStyles.test(path) || presentationTranslations.test(path) || documentation.test(path) ||
    ['AGENTS.md', 'README.md', 'CLAUDE.md', 'LICENSE'].includes(path);
}

export function requiresRolloutCapacity({ eventName, paths, baseline = false, releaseCandidate = false, benchmark = false, ref = '' } = {}) {
  if (baseline || releaseCandidate || typeof ref !== 'string' || ref.startsWith('refs/tags/')) return true;
  if (eventName === 'workflow_dispatch') return benchmark !== true;
  if (eventName !== 'pull_request' && eventName !== 'push') return true;
  if (!Array.isArray(paths) || paths.length === 0) return true;
  // A missing element is an unknown change, just like a path outside the allowlist.
  for (const path of paths) if (!isPresentationOrDocumentation(path)) return true;
  return false;
}

export function verifyRolloutScope(report, sha, full) {
  if (typeof full !== 'boolean' || !/^[a-f0-9]{40}$/.test(sha ?? '') ||
      report?.sourceCommit !== sha || report.status !== 'passed' ||
      report.capacity?.mode !== (full ? 'full' : 'standard') ||
      report.capacity?.status !== (full ? 'passed' : 'not-selected')) {
    throw new Error('Rollout evidence does not match the planned scope and commit');
  }
  if (full) {
    const scale = report.checks.find(check => check.name === '10000 investigations / 100000 events capacity and list latency');
    if (scale?.status !== 'passed' || scale.evidence?.seededInvestigations !== 10000 ||
        scale.evidence.seededEvents !== 100000 || scale.evidence.list?.samples !== 3) {
      throw new Error('Missing full-scale investigation list evidence');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, expected] = process.argv.slice(2);
  if (!file || !['true', 'false'].includes(expected)) throw new Error('Expected a rollout report and a boolean capacity selection');
  verifyRolloutScope(JSON.parse(readFileSync(file, 'utf8')), process.env.GITHUB_SHA, expected === 'true');
}
