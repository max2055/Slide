import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { requiresRolloutCapacity, touchesRolloutCapacity } from './rollout-capacity.mjs';

export const selections = ['api', 'browser', 'integration', 'recovery', 'sandbox', 'rollout', 'artifact', 'code'];

// Keep nested documentation paths explicit: Markdown can also be runtime input.
const governanceDocs = new Set(['frontend/AGENTS.md', 'scripts/ci/README.md']);
const docOnly = /^(?:docs\/.*\.mdx?$|(?:README|AGENTS|CLAUDE)\.md$|LICENSE$|\.planning\/)/i;
// Shared boundaries: any change here keeps the complete candidate.
const crossCutting = /(?:security|authorization|permission|credential|sandbox|approval|auth\/|adapter\/|websocket|(?:^|\/)ws\/|investigations\/|migrations\/|(?:^|\/)sql\/|contracts\/|db-connection|worker-startup|lifecycle\/)/i;
// Metric data, quality and query-chain changes keep their end-to-end checks.
const dataPath = /(?:metrics|metric-|quality|query)/i;
// Worker and scheduling chains are exercised by the recovery qualification
// (lease/failover, bounded queue, report and schedule recovery), so they keep it.
const workerPath = /(?:worker|schedul)/i;
// The recovery qualification runs the workflow assembly and report outbox
// tests directly, so the whole workflows module keeps recovery even where a
// file name mentions neither worker nor scheduling.
const workflowPath = /^apps\/db-ops-api\/src\/workflows\//;

// Only declaration edits in this existing page stylesheet can take the short PR route.
const chatTextStyle = 'frontend/src/app/styles/chat/text.css';
export function narrowChatStylePatch(patch) {
  if (/^(?:old mode|new mode|new file mode|deleted file mode) /m.test(patch)) return false;
  const properties = { '+': [], '-': [] };
  for (const line of patch.split('\n')) {
    if (!/^[+-]/.test(line) || /^(?:\+\+\+ |--- )/.test(line)) continue;
    const declaration = /^[+-]\s+([a-z][a-z-]*):\s*[^{};@\\/]+;\s*$/.exec(line);
    if (!declaration || /url\s*\(/i.test(line)) return false;
    properties[line[0]].push(declaration[1]);
  }
  return properties['+'].length > 0 && properties['+'].sort().join(',') === properties['-'].sort().join(',');
}

export function layoutChanged(paths) {
  return paths.some(path => path.startsWith('frontend/') && (
    /^frontend\/src\/(?:app\/ui|components)\//.test(path) || /(?:\.css$|[-/]styles?[-.])/.test(path) || /(?:resource-search|investigation-governance|instance-query|instances-db|servers-page|network-devices-page|playwright\.)/.test(path)
  ));
}

export function planChecks(eventName, paths = [], { localStyle = false } = {}) {
  const plan = { ...Object.fromEntries(selections.map(key => [key, false])), prioritizeApi: false };
  const full = () => Object.assign(plan, Object.fromEntries(selections.map(key => [key, true])));
  if (eventName !== 'pull_request' || paths.length === 0) return full();
  if (localStyle && paths.length === 1 && paths[0] === chatTextStyle) {
    return { ...plan, code: true, pageStyleOnly: true };
  }
  for (const path of paths) {
    if (docOnly.test(path) || governanceDocs.has(path)) continue;
    // Unknown or cross-cutting paths never shrink the candidate.
    if (crossCutting.test(path)) return full();
    if (/^frontend\/(?:src|e2e|public)\//.test(path)) {
      plan.browser = plan.integration = true;
      plan.code = true;
      continue;
    }
    if (/^apps\/db-ops-api\//.test(path)) {
      // Package, entry point or unknown backend location: verify everything.
      if (/^apps\/db-ops-api\/(?:package\.json|[^/]+$)/.test(path)) return full();
      if (dataPath.test(path)) { plan.api = plan.code = plan.browser = plan.integration = plan.recovery = true; continue; }
      if (workflowPath.test(path) || workerPath.test(path)) { plan.api = plan.code = plan.recovery = true; continue; }
      // Anything not explicitly classified is an unknown backend module, so
      // the conservative default keeps the complete candidate.
      return full();
    }
    return full();
  }
  return plan;
}

export function requiredJobs(plan) {
  for (const key of selections) {
    if (typeof plan?.[key] !== 'boolean') throw new Error(`Invalid CI selection: ${key}`);
  }
  if (plan.pageStyleOnly !== undefined && (typeof plan.pageStyleOnly !== 'boolean' ||
      (plan.pageStyleOnly && (!plan.code || plan.packedCode || selections.some(key => key !== 'code' && plan[key]))))) {
    throw new Error('Invalid page stylesheet qualification');
  }
  for (const key of ['rolloutCapacity', 'reuseApiQualification', 'layoutMatrix']) {
    if (plan[key] !== undefined && typeof plan[key] !== 'boolean') throw new Error(`Invalid CI selection: ${key}`);
  }
  if (plan.reuseApiQualification && (!plan.api || !plan.latencyFast)) throw new Error('Invalid API qualification reuse');
  if (plan.rolloutCapacity && !plan.rollout) throw new Error('Capacity qualification requires rollout');
  if (plan.integration && !plan.browser) throw new Error('Integration requires browser checks');
  if (plan.rollout && !plan.api) throw new Error('Rollout requires the full SQL candidate');
  if (plan.packedCode !== undefined && typeof plan.packedCode !== 'boolean') throw new Error('Invalid CI packed code selection');
  if (typeof plan.prioritizeApi !== 'boolean') throw new Error('Invalid priority for API qualification');
  if ((plan.latencyFast !== undefined && typeof plan.latencyFast !== 'boolean') || (plan.latencyFast && !plan.prioritizeApi)) {
    throw new Error('Invalid CI latency schedule');
  }
  if ((plan.apiEarly !== undefined && typeof plan.apiEarly !== 'boolean') || (plan.apiEarly && (!plan.api || !plan.latencyFast))) {
    throw new Error('Invalid first-wave API qualification');
  }
  if ((plan.fixtureReuse !== undefined && typeof plan.fixtureReuse !== 'boolean') || (plan.fixtureReuse && !plan.latencyFast)) {
    throw new Error('Invalid CI fixture reuse selection');
  }
  if ((plan.schemaEfficiency !== undefined && typeof plan.schemaEfficiency !== 'boolean') ||
      (plan.schemaEfficiency && !plan.fixtureReuse)) {
    throw new Error('Invalid CI schema and browser setup selection');
  }
  if ((plan.firstWave !== undefined && typeof plan.firstWave !== 'boolean') ||
      (plan.firstWave && (!plan.code || !plan.artifact || !plan.fixtureReuse || !plan.apiEarly || !plan.integration))) {
    throw new Error('Invalid first-wave frontend and browser checks');
  }
  if ((plan.runtimeUpgradeEarly !== undefined && typeof plan.runtimeUpgradeEarly !== 'boolean') ||
      (plan.runtimeUpgradeEarly && !plan.firstWave)) {
    throw new Error('Invalid first-wave runtime and upgrade qualification');
  }
  if (!plan.code && [plan.api, plan.browser, plan.integration, plan.recovery, plan.sandbox, plan.rollout, plan.artifact].some(Boolean)) {
    throw new Error('Documentation-only selection cannot require code checks');
  }
  return {
    backend: plan.code && !plan.pageStyleOnly, frontend: plan.code && !plan.firstWave, 'frontend-early': plan.firstWave === true,
    'agent-core': plan.code && !plan.packedCode && !plan.pageStyleOnly,
    'sandbox-controller': plan.code && !plan.packedCode && !plan.pageStyleOnly, security: true,
    browser: plan.browser && (!plan.firstWave || plan.runtimeUpgradeEarly === true), 'browser-audit-early': plan.firstWave === true,
    'browser-edge-qualification': plan.integration,
    'browser-qualification': plan.integration && plan.prioritizeApi && !plan.latencyFast,
    'browser-qualification-baseline': plan.integration && !plan.prioritizeApi,
    'browser-qualification-early': plan.integration && plan.latencyFast === true,
    'browser-runtime-upgrade': plan.runtimeUpgradeEarly === true,
    'investigation-workspace-qualification': plan.integration && !plan.firstWave,
    'investigation-workspace-early': plan.firstWave === true,
    'recovery-qualification': plan.recovery, 'investigation-api-qualification': plan.api && !plan.apiEarly,
    'investigation-api-early': plan.api && plan.apiEarly === true,
    'investigation-rollout-qualification': plan.rollout, 'rootless-sandbox-qualification': plan.sandbox,
  };
}

export function validateResults(plan, needs, includeRelease = true) {
  if (needs?.plan?.result !== 'success') throw new Error('CI planning did not succeed');
  const jobs = requiredJobs(plan);
  if (includeRelease) jobs['release-artifact'] = plan.artifact;
  const failures = [];
  for (const [name, selected] of Object.entries(jobs)) {
    const expected = selected ? 'success' : 'skipped';
    if (needs[name]?.result !== expected) failures.push(`${name}: expected ${expected}, got ${needs[name]?.result ?? 'missing'}`);
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (!eventName) throw new Error('GITHUB_EVENT_NAME is required');
  let paths = [];
  let range;
  if (eventName === 'pull_request') {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const base = event.pull_request?.base?.sha;
    const head = event.pull_request?.head?.sha;
    if (![base, head].every(sha => typeof sha === 'string' && /^[a-f0-9]{40,64}$/.test(sha))) {
      throw new Error('Missing or invalid pull request commit range');
    }
    range = `${base}...${head}`;
  } else if (eventName === 'push') {
    const { before, after } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    if ([before, after].every(sha => /^[a-f0-9]{40}$/.test(sha) && !/^0+$/.test(sha))) range = `${before}..${after}`;
  }
  if (range) {
    try {
      paths = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', range, '--'], { encoding: 'utf8' }).split('\0').filter(Boolean);
    } catch (error) {
      if (eventName !== 'push') throw error;
      // An unavailable before-commit (for example a force-push) requires full qualification.
    }
  }
  const baseline = process.env.CI_SCOPE_BASELINE === '1';
  const layoutMatrix = !baseline && (process.env.CI_LAYOUT_MATRIX === '1' ||
    (['push', 'pull_request'].includes(eventName) && (paths.length === 0 || layoutChanged(paths))));
  if (process.argv.includes('--layout-env')) {
    appendFileSync(process.env.GITHUB_ENV, `CI_LAYOUT_MATRIX=${layoutMatrix ? '1' : ''}\n`);
    process.exit(0);
  }
  const localStyle = !baseline && eventName === 'pull_request' && paths.length === 1 && paths[0] === chatTextStyle &&
    narrowChatStylePatch(execFileSync('git', ['diff', '--no-ext-diff', '--unified=0', range, '--', chatTextStyle], { encoding: 'utf8' }));
  const plan = planChecks(eventName, paths, { localStyle });
  const capacity = requiresRolloutCapacity({ eventName, paths, baseline, ref: process.env.GITHUB_REF || '', benchmark: process.env.CI_ROUTINE_DISPATCH === '1' });
  if (capacity && !baseline && eventName === 'pull_request' && touchesRolloutCapacity(paths)) {
    plan.api = plan.rollout = true;
  }
  plan.rolloutCapacity = plan.rollout && capacity;
  plan.layoutMatrix = layoutMatrix;
  plan.packedCode = plan.code && !plan.pageStyleOnly && process.env.CI_PACK_CODE === 'true';
  plan.prioritizeApi = process.env.CI_PRIORITIZE_API === 'true';
  plan.latencyFast = process.env.CI_LATENCY_FAST === 'true';
  plan.apiEarly = plan.api && plan.latencyFast && eventName !== 'pull_request';
  plan.fixtureReuse = plan.latencyFast && process.env.CI_FIXTURE_REUSE === 'true';
  plan.schemaEfficiency = plan.fixtureReuse && process.env.CI_SCHEMA_EFFICIENCY === 'true';
  plan.firstWave = plan.fixtureReuse && plan.apiEarly && plan.artifact && plan.integration;
  plan.runtimeUpgradeEarly = plan.firstWave && process.env.CI_RUNTIME_UPGRADE_EARLY === 'true';
  plan.reuseApiQualification = !baseline && plan.api && plan.latencyFast;
  requiredJobs(plan);
  const output = [`selection=${JSON.stringify(plan)}`, ...Object.entries(plan).map(([key, value]) => `${key}=${value}`)].join('\n') + '\n';
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## CI execution plan\n\nEvent: ${eventName}; changed paths: ${paths.length}.\n\n| Check | Selected |\n| --- | --- |\n${Object.entries(plan).map(([key, value]) => `| ${key} | ${value} |`).join('\n')}\n`);
  }
  console.log(output);
}
