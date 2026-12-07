#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

browser=(pnpm --filter slide-frontend exec playwright test)
bootstrap=(pnpm --filter slide-api exec tsx tests/bootstrap-http.acceptance.ts)

require_separate_mysql() {
  local primary_port="$1" second_port="${CI_BROWSER_SECOND_MYSQL_PORT:-}"
  if [[ ! "$primary_port" =~ ^[1-9][0-9]{0,4}$ || ! "$second_port" =~ ^[1-9][0-9]{0,4}$ ]] ||
    (( primary_port > 65535 || second_port > 65535 || primary_port == second_port )); then
    echo 'CI_BROWSER_SECOND_MYSQL_PORT must identify a separate MySQL service on this host' >&2
    exit 2
  fi
}

require_grouped_mysql() {
  local primary_port="${DB_PORT:-}" second_port="${CI_BROWSER_SECOND_MYSQL_PORT:-}"
  local third_port="${CI_BROWSER_THIRD_MYSQL_PORT:-}"
  if [[ "${SLIDE_CI_FIXTURE_REUSE:-}" != 1 ]]; then
    echo 'Grouped browser qualification requires SLIDE_CI_FIXTURE_REUSE=1' >&2
    exit 2
  fi
  require_separate_mysql "$primary_port"
  if [[ ! "$third_port" =~ ^[1-9][0-9]{0,4}$ ]] ||
    (( third_port > 65535 || third_port == primary_port || third_port == second_port )); then
    echo 'CI_BROWSER_THIRD_MYSQL_PORT must identify a third separate MySQL service on this host' >&2
    exit 2
  fi
}

report_pair() {
  printf '%s: exit %d; %s: exit %d\n' "$1" "$2" "$3" "$4"
  if (( $2 != 0 )); then return "$2"; fi
  return "$4"
}

wait_for_pair() {
  local first_status=0 second_status=0
  wait "$2" || first_status=$?
  wait "$4" || second_status=$?
  report_pair "$1" "$first_status" "$3" "$second_status"
}

cleanup_bootstrap_scratch() {
  local result=$?
  if ! rm -rf "$bootstrap_scratch"; then
    echo 'Could not clean up bootstrap qualification scratch directories' >&2
    if (( result == 0 )); then result=1; fi
  fi
  exit "$result"
}

run_managed_browser() (
  local name="$1" first_port="$2"
  shift 2
  export QUALIFICATION_FRONTEND_PORT="$first_port"
  export QUALIFICATION_API_PORT="$((first_port + 1))"
  export QUALIFICATION_WS_PORT="$((first_port + 2))"
  export QUALIFICATION_CANCELLABLE_LLM_PORT="$((first_port + 3))"
  export PLAYWRIGHT_MANAGED_ENV=1 PLAYWRIGHT_BASE_URL="http://127.0.0.1:$first_port"
  export TMPDIR="$managed_scratch/$name/tmp"
  export AGENT_WORKSPACE="$managed_scratch/$name/agent"
  export QUALIFICATION_VITE_CACHE_DIR="$managed_scratch/$name/vite"
  mkdir -p "$TMPDIR" "$AGENT_WORKSPACE"
  exec "${browser[@]}" "$@" --workers=1 --output="test-results-browser-qualification/$name"
)

case "${1:-}" in
  tls-auth)
    "${browser[@]}" --config playwright.investigation-tls.config.ts
    "${browser[@]}" release-critical-paths.spec.ts release-security.spec.ts agent-cancellation.spec.ts \
      --grep 'qualification login|qualification security boundary|viewer cannot|Stop cancels' --workers=1
    ;;
  sql-cron)
    require_separate_mysql "${DB_PORT:-}"
    base_port="${CI_BROWSER_MANAGED_PORT_BASE:-53000}"
    if [[ ! "$base_port" =~ ^[1-9][0-9]{0,4}$ ]] || (( base_port > 65528 )); then
      echo 'CI_BROWSER_MANAGED_PORT_BASE must allow eight consecutive valid ports' >&2
      exit 2
    fi
    managed_scratch="$(mktemp -d "${RUNNER_TEMP:-/tmp}/slide-browser.XXXXXX")"
    trap 'rm -rf "$managed_scratch"' EXIT
    QUALIFICATION_MANAGED_DB_NAME=db_ops_ai_qualification \
      run_managed_browser sql "$base_port" release-security.spec.ts sql-console-entry.spec.ts \
      --grep 'direct SQL execution|concurrent approval reviews|approval cancellation and retry|SQL workbench editor' &
    sql_pid=$!
    (
      # Both managed browser services use the workflow's injected DB_PASSWORD.
      export DB_PORT="$CI_BROWSER_SECOND_MYSQL_PORT"
      export QUALIFICATION_MANAGED_DB_NAME=db_ops_ai_qualification_ci_cron
      export QUALIFICATION_MYSQL_PORT="$DB_PORT" QUALIFICATION_MYSQL_PASSWORD="$DB_PASSWORD"
      export QUALIFICATION_MYSQL_DATABASE="$QUALIFICATION_MANAGED_DB_NAME"
      unset QUALIFICATION_PG_HOST QUALIFICATION_PG_PORT QUALIFICATION_PG_USER QUALIFICATION_PG_DATABASE QUALIFICATION_PG_PASSWORD
      run_managed_browser cron "$((base_port + 4))" cron-live.spec.ts
    ) &
    cron_pid=$!
    wait_for_pair 'SQL approvals' "$sql_pid" 'Cron browser' "$cron_pid"
    ;;
  runtime)
    bash scripts/qualification/run-agent-runtime.sh --mode mysql --runtime-only
    node --experimental-vm-modules --test frontend/playwright.agent-runtime.config.test.mjs
    "${browser[@]}" agent-runtime.spec.ts --config playwright.agent-runtime.config.ts --workers=1
    ;;
  feedback-streaming)
    case "${CI_FULL_API:-}" in
      true|false) ;;
      *) echo 'CI_FULL_API must be true or false' >&2; exit 2 ;;
    esac
    pnpm --filter slide-api exec tsx --test \
      ../../tests/qualification/investigation-eval.test.ts \
      ../../tests/qualification/investigation-real-eval.test.ts \
      ../../tests/qualification/investigation-quality.test.ts \
      ../../tests/qualification/investigation-runtime.mysql.test.ts
    if [[ "$CI_FULL_API" == false ]]; then
      pnpm --filter slide-api exec vitest run \
        src/investigations/feedback.mysql.test.ts src/investigations/feedback.production.mysql.test.ts
    fi
    "${browser[@]}" --config playwright.streaming-live.config.ts
    ;;
  bootstrap)
    : "${BOOTSTRAP_TEST_MYSQL_PORT:?Dedicated BOOTSTRAP_TEST_MYSQL_PORT required}"
    if [[ "${SLIDE_CI_LATENCY_FAST:-}" == 1 ]]; then
      require_separate_mysql "$BOOTSTRAP_TEST_MYSQL_PORT"
    fi
    pnpm --filter slide-api exec vitest run \
      src/config/security-config.test.ts src/migrations/production-bootstrap.mysql.test.ts
    if [[ "${SLIDE_CI_LATENCY_FAST:-}" == 1 ]]; then
      # Each scenario allocates its own schema and listener ports.
      bootstrap_scratch="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/slide-bootstrap.XXXXXX")"
      trap cleanup_bootstrap_scratch EXIT
      mkdir -p "$bootstrap_scratch/invalid" "$bootstrap_scratch/fresh"
      TMPDIR="$bootstrap_scratch/invalid" "${bootstrap[@]}" invalid-config &
      invalid_pid=$!
      TMPDIR="$bootstrap_scratch/fresh" BOOTSTRAP_TEST_MYSQL_PORT="$CI_BROWSER_SECOND_MYSQL_PORT" \
      BOOTSTRAP_TEST_MYSQL_PASSWORD="${CI_BROWSER_SECOND_MYSQL_PASSWORD-${BOOTSTRAP_TEST_MYSQL_PASSWORD:-}}" \
        "${bootstrap[@]}" fresh-install &
      fresh_pid=$!
      wait_for_pair 'Invalid configuration' "$invalid_pid" 'Fresh installation' "$fresh_pid"
    else
      "${bootstrap[@]}" invalid-config
      "${bootstrap[@]}" fresh-install
    fi
    ;;
  bootstrap-upgrade)
    require_separate_mysql "${BOOTSTRAP_TEST_MYSQL_PORT:-}"
    # The migration advisory lock is server-wide, even with separate schemas.
    "${bootstrap[@]}" legacy-upgrade &
    upgrade_pid=$!
    BOOTSTRAP_TEST_MYSQL_PORT="$CI_BROWSER_SECOND_MYSQL_PORT" \
    BOOTSTRAP_TEST_MYSQL_PASSWORD="${CI_BROWSER_SECOND_MYSQL_PASSWORD-${BOOTSTRAP_TEST_MYSQL_PASSWORD:-}}" \
      "${bootstrap[@]}" legacy-takeover &
    takeover_pid=$!
    wait_for_pair 'Legacy upgrade' "$upgrade_pid" 'legacy takeover' "$takeover_pid"
    ;;
  runtime-upgrade)
    require_grouped_mysql
    runtime_status=0 upgrade_status=0
    # Runtime uses the primary server. The two legacy upgrade processes each
    # own a different MySQL server, workspace, listener ports and output.
    bash scripts/qualification/run-browser-qualification.sh runtime &
    runtime_pid=$!
    if [[ "${CI_RUNTIME_UPGRADE_PARALLEL:-}" != 1 ]]; then
      wait "$runtime_pid" || runtime_status=$?
    fi
    DB_PORT="$CI_BROWSER_SECOND_MYSQL_PORT" BOOTSTRAP_TEST_MYSQL_PORT="$CI_BROWSER_SECOND_MYSQL_PORT" \
    CI_BROWSER_SECOND_MYSQL_PORT="$CI_BROWSER_THIRD_MYSQL_PORT" \
      bash scripts/qualification/run-browser-qualification.sh bootstrap-upgrade || upgrade_status=$?
    if [[ "${CI_RUNTIME_UPGRADE_PARALLEL:-}" == 1 ]]; then
      wait "$runtime_pid" || runtime_status=$?
    fi
    report_pair 'Runtime' "$runtime_status" 'Bootstrap upgrade' "$upgrade_status"
    ;;
  sql-cron-feedback)
    require_grouped_mysql
    sql_status=0 feedback_status=0
    bash scripts/qualification/run-browser-qualification.sh sql-cron || sql_status=$?
    (
      unset QUALIFICATION_PG_HOST QUALIFICATION_PG_PORT QUALIFICATION_PG_USER QUALIFICATION_PG_DATABASE QUALIFICATION_PG_PASSWORD
      export DB_PORT="$CI_BROWSER_THIRD_MYSQL_PORT" QUALIFICATION_MYSQL_PORT="$CI_BROWSER_THIRD_MYSQL_PORT"
      export T06_TEST_MYSQL_PORT="$CI_BROWSER_THIRD_MYSQL_PORT" T11_TEST_MYSQL_PORT="$CI_BROWSER_THIRD_MYSQL_PORT"
      exec bash scripts/qualification/run-browser-qualification.sh feedback-streaming
    ) || feedback_status=$?
    report_pair 'SQL and Cron' "$sql_status" 'Feedback and streaming' "$feedback_status"
    ;;
  *)
    echo 'Usage: run-browser-qualification.sh tls-auth|sql-cron|runtime|feedback-streaming|bootstrap|bootstrap-upgrade|runtime-upgrade|sql-cron-feedback' >&2
    exit 2
    ;;
esac
