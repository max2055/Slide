# CI execution policy

The [CI workflow](../../.github/workflows/ci.yml) runs for PRs targeting main,
main pushes, manual dispatch and daily at 18:23 UTC. The `plan` job applies
source policy and scans for new secrets before selecting jobs. Its Actions
summary shows the selection for that run.

Each PR uses its full diff from the merge base, including old and new paths for
renames. The selector maps changed paths to required jobs and its tests cover
the boundaries illustrated below. [Selector](./plan.mjs) · [Selection tests](./plan.test.mjs)

| A PR changes only this path | Selected work after planning |
| --- | --- |
| `docs/slide/README.md` | Security checks and final result checks. The four base code jobs are skipped. |
| Existing declaration values only in `frontend/src/app/styles/chat/text.css` | Security, frontend typecheck, build and unit tests, plus the chat text browser suite at 1366×768, 1440×900 and 1920×1080. Selector/import changes or mixed paths use the ordinary planner. |
| `frontend/src/app/styles/layout.css` | Security, base code jobs, browser tests and real SQL-backed browser qualification. |
| `apps/db-ops-api/src/workflows/outbox-service.ts` | Security, base code jobs, full API/MySQL and recovery. |
| `apps/db-ops-api/src/metrics/storage.ts` | The same checks as the workflow example, plus browser and SQL-backed browser qualification. |
| `apps/db-ops-api/src/alert-evaluator.ts` | Full candidate, including rootless sandbox, rollout capacity and packaging. |

Except for the page-only stylesheet route, base code checks cover the backend, frontend, Agent Core and sandbox
controller. The default schedule runs the last two on the `security` runner
when code checks are selected. A failure in either fails that job and the gate.
Mixed changes combine their selections. A cross-cutting or unclassified code path,
generated contract JSON or an empty diff selects the full candidate. Main pushes,
scheduled runs and manual runs also select the full candidate.

## Coverage ownership

- `backend` owns the ordinary API suite when the full MySQL candidate is not
  selected. Otherwise `investigation-api-qualification` runs the complete suite,
  including the ordinary tests and all enabled SQL gates. They never both run
  the same full API suite in one workflow. Ten matrix legs each run three
  isolated Vitest processes in parallel. Their assignments use the full Vitest
  inventory and historical wall times. Execution recovery and selected long
  suites split by exact test name. Each worker runs one isolated
  MySQL 8.4 server for both API and Operations tests and verifies its result
  file against its assigned inventory. The runner installs Chromium when an
  assigned test needs it. It pulls the MySQL image once and overlaps the pull
  with dependency installation. Selected final-schema suites restore a clean
  migration template from that disposable server into a separate schema per
  fixture. The original migration, upgrade, and recovery scenarios still run
  through their own entry points.
- `investigation-workspace-qualification` owns the Investigation browser
  configuration, including both feedback specs. Workspace and the `browser`
  audit each run eight Playwright shards on four runners. Independent long
  cases split by Playwright test ID, and each shard verifies its assigned IDs.
  The two Workspace processes use separate disposable MySQL servers. The
  streaming audit regression stays on the first runner. `browser-qualification` owns
  TLS/login/runtime/cron/candidate-isolation/streaming and the production
  administrator initialization and upgrade scenarios, grouped by fixture.
  Four runners share setup within each browser qualification group. Runtime
  and upgrade, and SQL/Cron and feedback/streaming, each prepare dependencies,
  Chromium and the MySQL image once while keeping separate databases.
  `browser-edge-qualification` owns Edge critical paths and instance-query.
  Feedback evaluation/runtime qualification remains; its SQL files run
  separately only when the full API candidate is not selected.
- `investigation-rollout-qualification` owns the 10k duplicate / 100k event capacity
  fixture. Standalone `--rollout`, nightly and the manual release candidate use the original
  10,000 investigations and 100,000 events. Routine rollout still exercises real
  authorized pagination, independent 10,000-event idempotency and rollout controls.
  Its `--rollout` mode does not repeat SQL or browser suites. The former
  31-file / 575-test SQL stage is covered by the full API candidate (verified
  against run 38677311260's raw API report).
- Runtime MySQL qualification retains its distinct runtime checks. The extra
  Vitest suites from the standalone wrapper are already part of the full API
  candidate; CI uses `--runtime-only`. Related backend changes always select API.
- `security` owns the production dependency audit and the production-source
  secret scan. The `plan` job separately checks for newly introduced secrets
  across all text paths, including documentation and tests. Rootless CI
  uses `--runtime-only` for security tests, deployment checks and real sandbox
  execution. Standalone rootless and release-security commands keep all scans.
- Recovery scripts retain their separate process/container failure scenarios.
  Four runners group independent work with separate disposable fixtures.
  Analysis dispatch recovery, alert-event transitions and instance removal
  run there only when the full MySQL API suite is absent. The latency schedule
  also uses full API results for the overlapping authorization, investigation
  bridges and metric retention suites. The API reports verify that the
  transferred cases ran, and V23 source still runs with its own MySQL fixtures.
- The frontend check can prepare a build with the candidate's traceable build
  ID. Packaging verifies that build belongs to the same commit, assembles the
  release after all upstream checks pass, and runs the rollback drill before
  uploading the release. It runs for full candidates, including packaging/CI
  changes on PRs.

Use `pnpm --filter slide-frontend test:browser` for ordinary desktop browser
regressions. The historical `run-MAX-*.sh` browser wrappers are opt-in
qualification entry points with their own fixtures.

To compare schedules on one commit, dispatch `CI` twice on the same ref, once
with `baseline=true` and once with the default `baseline=false`. Wait for each
run before dispatching the next so they use the runner pool independently.
Both runs execute the full candidate, including its publication and rollback
gate. Use the Actions run SHA and job timestamps when comparing results.

To measure the API and Workspace fixture changes and updated Audit weights on
standard GitHub runners, dispatch the same commit with `baseline=false` and
`fixture_baseline=true` for the previous configuration. Dispatch it again with
`fixture_baseline=false` after the first run finishes. Audit assigns entire spec
files and verifies the selected test IDs from its Playwright reports.

To compare API scheduling and image preparation, keep
`baseline=false` and `fixture_baseline=false` in both runs and switch only
`api_schedule_baseline` from `true` to `false`. Wait for the first run to finish.
Both modes use the same API worker assignments and standard hosted runners.
Use `latency_baseline=true` with the other comparison inputs off to measure
the previous six-leg API schedule, two-runner Audit and Workspace and
rootless-before-browser scheduling. Run the same commit again with
`latency_baseline=false` after the first run settles to measure the latency
schedule. Both runs require the same coverage, database versions, release
checksum, rollback drill and final gate. Measure runner queue with job
`created_at` to `started_at` and keep dependency wait separate.

On main, nightly and manual latency runs, the full API matrix starts alongside
planning because those events always require it. The fixture reuse schedule
also starts frontend, Audit and Workspace in that wave. PRs still select work
from their changed paths. The release gate checks the selected jobs and the
result of planning. When using the older fixture or API scheduling
comparisons above, set `latency_baseline=true` in both runs to hold the newer
shard counts and scheduling constant.

To measure fixture reuse and first-wave scheduling, dispatch the same commit
first with `fixture_reuse_baseline=true` and then with it set to `false` after
the first run completes. Keep every other comparison input off in both runs.
The control keeps the ten-leg API plan, six browser qualification runners and
the previous initialization and job ordering. Both runs execute the release
precheck, archive checksum verification, rollback drill, and final gate.
The frontend observation-detail test uses the same native toggle and fixture
in both runs.

To measure the subsequent API schema, Edge, and Workspace optimizations,
dispatch the same commit first with `schema_efficiency_baseline=true` and
then with it set to `false` after the first run completes. Keep the earlier
baseline inputs off. Both runs retain the ten-leg API, four groups of
managed browser qualification, first-wave frontend and browser checks,
independent migration and recovery qualification, rollback, and release
gate. Compare wall time and the sum of job durations before packaging.

## Desktop scope and same-commit comparisons

Normal desktop coverage uses 1440×900 light for complete business flows. Resource
search also checks keyboard and control reachability at 1366×768 and table layout
at 1920×1080. Access revocation, stale responses, session recovery, source
credentials and Edge TLS still block the candidate. Layout changes exercise the
extended layout checks. The manual layout profile additionally collects the
historical mobile and theme variants.

The ten-leg full API run can own the shared bounded-queue scenario and the
security unit suite. Each leg verifies its assigned Vitest report and writes a
small manifest of passed cases. One leg independently collects the expected test
names in parallel with its workers. The release precheck verifies the combined case inventory,
successful owners, workflow run and commit. A candidate without packaging
verifies the same evidence at the final gate. The standalone recovery and
rootless qualification entry points keep their own checks, including the real
sandbox and deployment qualification.

Dispatch the following profiles **sequentially on the same commit** using the
workflow's `scope_profile` input. Leave the older baseline inputs off.

| Profile | Coverage and output |
| --- | --- |
| `previous` | Prior coverage and duplicate qualification, with the earlier default browser inventory. Full capacity and release checks. |
| `release` (default) | Current desktop and API ownership policy, full capacity, rollback drill and release artifact. |
| `routine` | Benchmark the ordinary rollout path with the same full job graph and rollback drill. The artifact is named `ci-rehearsal-<sha>`. |
| `layout` | Release checks plus the extended browser layout and historical compatibility matrix. |

Main pushes still run all job families. Their diff determines whether to include
capacity. Investigation list, authorization, SQL, migration, driver, fixture and
unclassified changes keep full-scale qualification. Nightly and release
candidates always require it. Only runs with full-scale qualification produce
the `slide-<sha>` Actions artifact. For a rehearsal-only main build, dispatch
`release` on the shipping commit to produce its qualified package.
Both 10,000-event idempotency checks keep their original scale.

## Runtime and API worker scheduling

For a full release comparison, dispatch the same branch at the same commit with
`scope_profile=release` in both runs. Set `runner_schedule_baseline=true` for
the control, wait for completion, then run with `runner_schedule_baseline=false`.
Leave the other baseline switches off. Both runs must produce a release archive,
pass the upstream evidence checks, and complete the rollback drill and final gate.

On unconditional full runs, runtime and legacy upgrade start in the first wave,
alongside all ten API legs. Audit leg 3 starts after planning to leave a slot
available. The runtime checks and the two legacy scenarios use three independent
MySQL servers. PRs continue to select browser checks from the changed paths.

API assignment weights use measured wall time including setup and imports.
Execution recovery remains split by case, verification uses two case groups,
and alert bridge pool and action readiness run as whole suites. All four are
checked against the independent case discovery. The knowledge and feedback HTTP
suites can reuse their worker's migrated schema template. Each suite still
gets an empty database of its own before fixture data is seeded.

## Failure propagation

`release-artifact` runs when planning succeeds and selects packaging. It
validates every selected upstream check before building the package or running
the rollback drill. For candidates without packaging, GitHub skips the job and
`ci-gate` performs the only final validation.

`ci-gate` always runs after the selected checks settle. It requires success
from every selected job and an explicit skip from every unselected job,
including `release-artifact`. Missing, failed, cancelled or unexpectedly skipped
results, and invalid planning, fail the gate. GitHub branch protection on
`main` requires `ci-gate`.

Before reporting or changing branch protection for `main`, verify the effective
rules on GitHub.

## Validation contract

Run `node --test scripts/ci/*.test.mjs` for selection, failure propagation,
qualification wrapper modes and source-policy regression tests. Workflow changes
also require syntax validation; a local policy test is not a full GitHub candidate.
The final selected candidate must pass before merge, as required by the project
[quality gates](../../docs/slide/development/quality-gates.md).

## Incremental source policy

`pnpm ci:source-policy` checks added lines relative to HEAD, including staged,
unstaged and untracked source. To check committed work, run
`pnpm ci:source-policy <base> <head>`; pass the merge base for a PR.
The dependency-free Node entry point is `node scripts/ci/check-source-policy.mjs`.

The plan job runs it before selecting expensive qualification. PRs check the full
base/head merge-base range, pushes check before/head, and scheduled/manual runs
check the latest commit. Missing refs fail planning; selected gates cannot silently
skip this policy. Historical unchanged lines are not re-linted; renamed files are treated as
deleted and added, so their destination is scanned in full.

It rejects developer home/private credential paths and direct focused test
declarations in JS/TS, shell and workflow code under apps, packages, frontend,
tests, scripts and .github. Documentation and whole-line comments are excluded.
Diagnostics contain location and rule only, never source text. This is a textual
guard: dynamically assembled paths, aliased test APIs, schema correctness and
fixture lifetimes still require review and their existing qualification checks.
