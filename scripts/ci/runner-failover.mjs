import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const repo = 'max2055/Slide';
const owner = 'max2055';
const branch = 'codex/ci-runner-failover';
const apiVersion = '2026-03-10';
const pollMs = 10_000;
const leaseMs = 45_000;
const pickupMs = 120_000;
const fullRunMs = 25 * 60_000;
const cancellationMs = 7 * 60_000;

export function runnerLease(statuses, session, now = Date.now()) {
  const matching = statuses.find(status =>
    status.context === `slide-ci/runner-a/${session}` && status.creator?.login === owner);
  const age = now - Date.parse(matching?.created_at);
  if (matching?.state !== 'success' || !(age >= 0 && age <= leaseMs)) return 'offline';
  return ['idle', 'busy'].includes(matching.description) ? matching.description : 'offline';
}

export function localResult(jobs, lease, elapsed) {
  const failed = jobs.some(job => !['release-artifact', 'ci-gate'].includes(job.name) &&
    (job.conclusion === 'failure' || job.steps.some(step => step.conclusion === 'failure')));
  if (failed) return 'failed';
  const frontend = jobs.find(job => job.name === 'frontend' && job.runner_name?.startsWith('slide-failover-'));
  if (frontend?.conclusion === 'success') return 'finished';
  if (lease === 'offline') return 'disconnected';
  if (elapsed >= pickupMs && !frontend?.steps.some(step => step.name === 'Set up job' && step.started_at)) return 'unclaimed';
  return 'waiting';
}

export function packagingStarted(jobs) {
  return jobs.some(job => job.name === 'release-artifact' && job.steps.some(step =>
    step.name === 'Build traceable release artifact' && step.started_at && step.conclusion !== 'skipped'));
}

async function api(path, { method = 'GET', body, conflicts = false } = {}) {
  for (let i = 0; i < 4; i++) {
    let response;
    try {
      response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${process.env.GH_TOKEN}`,
          'x-github-api-version': apiVersion,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      if (method !== 'GET' || i === 3) throw new Error(`GitHub ${method} ${path} connection failed`, { cause: error });
      await sleep(1000 * (i + 1));
      continue;
    }
    if (conflicts && response.status === 409) return null;
    if (response.ok) return response.status === 200 ? response.json() : null;
    if (method !== 'GET' || i === 3 || (response.status !== 404 && response.status < 500)) {
      throw new Error(`GitHub ${method} ${path} returned ${response.status}`);
    }
    await sleep(1000 * (i + 1));
  }
}

async function main() {
  const sha = process.env.GITHUB_SHA;
  const session = process.env.FAILOVER_SESSION;
  if (process.env.GITHUB_REPOSITORY !== repo || process.env.GITHUB_REF !== `refs/heads/${branch}` ||
      process.env.GITHUB_ACTOR !== owner || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      process.env.GITHUB_RUN_ATTEMPT !== '1' ||
      !/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{24}$/.test(session) || !process.env.GH_TOKEN) {
    throw new Error('The failover coordinator requires the authorized branch, commit and session.');
  }

  function note(message) {
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n\n`);
  }

  async function lease() {
    return runnerLease(await api(`commits/${sha}/statuses?per_page=100`), session);
  }

  async function dispatch(mode) {
    const ref = await api(`git/ref/heads/${branch}`);
    if (ref.object.sha !== sha) throw new Error('The authorized branch moved; CI dispatch refused.');
    const response = await api('actions/workflows/ci.yml/dispatches', {
      method: 'POST',
      body: {
        ref: branch,
        inputs: { failover_mode: mode, failover_session: session, failover_sha: sha },
      },
    });
    const id = response?.workflow_run_id;
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('GitHub did not return a candidate run ID.');
    note(`Dispatched ${mode} candidate [${id}](https://github.com/${repo}/actions/runs/${id}) for ${sha}.`);
    return id;
  }

  async function snapshot(id) {
    const [run, response] = await Promise.all([
      api(`actions/runs/${id}`), api(`actions/runs/${id}/jobs?per_page=100`),
    ]);
    if (run.head_sha !== sha || run.head_branch !== branch || run.event !== 'workflow_dispatch' ||
        run.actor.login !== 'github-actions[bot]' || run.run_attempt !== 1) {
      throw new Error(`Candidate ${id} does not match the authorized run identity.`);
    }
    return { run, jobs: response.jobs };
  }

  function requireFullSuccess(id, state, mode) {
    const expectedFrontend = mode === 'local' ? `slide-failover-${session}` : '';
    const frontend = state.jobs.find(job => job.name === 'frontend');
    const release = state.jobs.find(job => job.name === 'release-artifact');
    const gate = state.jobs.find(job => job.name === 'ci-gate');
    const milestones = ['Require all selected checks before packaging', 'Build traceable release artifact',
      'Exercise atomic rollback', 'Run actions/upload-artifact@v4'];
    if (state.run.conclusion !== 'success' || frontend?.conclusion !== 'success' ||
        (expectedFrontend ? frontend.runner_name !== expectedFrontend : !frontend.runner_name?.startsWith('GitHub Actions ')) ||
        release?.conclusion !== 'success' || gate?.conclusion !== 'success' ||
        milestones.some(name => !release.steps.some(step => step.name === name && step.conclusion === 'success'))) {
      throw new Error(`Candidate ${id} failed full CI, publication or runner validation.`);
    }
    note(`Candidate ${id} passed full CI, rollback, upload and ci-gate.`);
  }

  async function stopLocal(id) {
    await api(`actions/runs/${id}/cancel`, { method: 'POST', conflicts: true });
    const started = Date.now();
    let forced = false;
    // The service may take five minutes to terminate an unreachable runner.
    // Read its state once more after the budget, since the final poll may straddle it.
    while (true) {
      const state = await snapshot(id);
      if (state.run.status === 'completed') return state;
      if (Date.now() - started >= cancellationMs) break;
      if (!forced && Date.now() - started >= 60_000) {
        await api(`actions/runs/${id}/force-cancel`, { method: 'POST', conflicts: true });
        forced = true;
      }
      await sleep(pollMs);
    }
    throw new Error('GitHub did not confirm cancellation of the local candidate.');
  }

  async function watch(id, mode) {
    const started = Date.now();
    while (Date.now() - started < fullRunMs) {
      const state = await snapshot(id);
      if (state.run.status === 'completed' && state.run.conclusion === 'success') {
        requireFullSuccess(id, state, mode);
        return true;
      }
      if (mode === 'local') {
        const result = localResult(state.jobs, await lease(), Date.now() - started);
        if (result === 'failed') throw new Error(`A selected check failed in local candidate ${id}.`);
        if (['disconnected', 'unclaimed'].includes(result)) {
          note(`Local candidate ${id} is ${result}; confirming its terminal state before fallback.`);
          const terminal = state.run.status === 'completed' ? state : await stopLocal(id);
          if (terminal.run.conclusion === 'success') {
            requireFullSuccess(id, terminal, mode);
            return true;
          }
          if (packagingStarted(terminal.jobs) || localResult(terminal.jobs, 'offline', 0) === 'failed') {
            throw new Error('Local candidate started packaging or recorded a test failure; automatic replay refused.');
          }
          return false;
        }
      }
      if (state.run.status === 'completed') throw new Error(`Candidate ${id} ended with ${state.run.conclusion}.`);
      await sleep(pollMs);
    }
    throw new Error(`Candidate ${id} exceeded the full CI observation budget.`);
  }

  const availability = await lease().catch(() => 'unavailable');
  note(`Runner A availability is ${availability}.`);
  if (availability === 'idle' && await watch(await dispatch('local'), 'local')) return;
  await watch(await dispatch('hosted'), 'hosted');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
