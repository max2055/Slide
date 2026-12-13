#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
mode="${1:---full}"
case "$mode" in --full|--integration|--api|--api-worker|--rollout|--rollout-standard) ;; *) echo 'Use --full, --integration, --api, --rollout or --rollout-standard' >&2; exit 64 ;; esac
rollout_args=(pnpm --filter slide-api exec tsx ../../tests/qualification/investigation-rollout.ts)
if [[ "$mode" == --rollout-standard ]]; then
  if [[ "$#" != 1 ]]; then echo '--rollout-standard does not take additional arguments' >&2; exit 64; fi
  if [[ "${CI_SCOPE_BASELINE:-}" != 1 ]]; then rollout_args+=(--standard); fi
fi
if [[ "$mode" == --api-worker ]]; then
  shift
  if [[ -n "${T12_API_CASE_FILE:-}" && -z "${T12_API_CASE_PATTERN:-}" || -z "${T12_API_CASE_FILE:-}" && -n "${T12_API_CASE_PATTERN:-}" ]]; then
    echo 'API worker case file and case pattern must be supplied together' >&2
    exit 64
  fi
  if [[ "$#" == 0 && -z "${T12_API_RECOVERY_PATTERN:-}" && -z "${T12_API_CASE_FILE:-}" ]]; then
    echo 'API worker requires at least one file or recovery case' >&2
    exit 64
  fi
fi
if [[ -n "${T12_API_SHARD:-}" && "$mode" != --api ]]; then
  echo 'T12_API_SHARD is only valid with --api' >&2
  exit 64
fi
if [[ -n "${T12_API_SHARD:-}" && ! "${T12_API_SHARD}" =~ ^([1-8]|exec)$ ]]; then
  echo 'T12_API_SHARD must be 1..8 or exec' >&2
  exit 64
fi
container="slide-t12-$$-$RANDOM"
export T12_OUTPUT_DIR="${T12_OUTPUT_DIR:-$root/.qualification/t12}"
mkdir -p "$T12_OUTPUT_DIR"
startup="$root/scripts/qualification/t12-startup.mjs"
container_requested=0
started_at=$SECONDS
cleanup() {
  local test_code=$? evidence_code=0 cleanup_code=0 stop_code remove_code absent
  trap - EXIT
  set +e
  if [[ "$container_requested" == 1 ]]; then
    node "$startup" snapshot "$T12_OUTPUT_DIR" "$container" before-cleanup || evidence_code=1
    docker stop --timeout 10 "$container" >/dev/null 2>&1; stop_code=$?
    docker rm "$container" >/dev/null 2>&1; remove_code=$?
    absent=0
    # A daemon error is not proof of absence. A successful name listing is.
    if remaining=$(docker ps -a --filter "name=^/${container}$" --format '{{.Names}}') && [[ -z "$remaining" ]]; then absent=1; fi
    node "$startup" cleanup "$T12_OUTPUT_DIR" "$container" "$stop_code" "$remove_code" "$absent" || cleanup_code=1
  fi
  node "$startup" stage "$T12_OUTPUT_DIR" test-exit "$test_code" "$((SECONDS-started_at))" || evidence_code=1
  node "$startup" stage "$T12_OUTPUT_DIR" observation-exit "$evidence_code" "$((SECONDS-started_at))" || evidence_code=1
  node "$startup" stage "$T12_OUTPUT_DIR" cleanup-exit "$cleanup_code" "$((SECONDS-started_at))" || evidence_code=1
  if [[ "$test_code" == 0 && ( "$evidence_code" != 0 || "$cleanup_code" != 0 ) ]]; then test_code=1; fi
  exit "$test_code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mysql_storage=(--memory=768m)
if [[ "$mode" == --api-worker && "${SLIDE_CI_FIXTURE_FAST:-}" == 1 ]]; then
  # API workers own these servers and discard their data during cleanup.
  # Keep InnoDB, binlogging and commit settings identical while speeding up DDL
  # and fsync on the disposable data directory. Application restarts still use
  # the same live MySQL server and exercise the persisted rows.
  mysql_storage=(--memory=1024m --tmpfs /var/lib/mysql:rw,size=640m)
fi
# Keep the disposable container until the trap has captured its state and logs.
mysql_run=(docker run --detach)
if [[ "$mode" == --api-worker && "${SLIDE_CI_API_SCHEDULE_FAST:-}" == 1 && "${T12_API_IMAGES_PREFETCHED:-}" == 1 ]]; then
  mysql_run+=(--pull=never)
fi
container_requested=1
"${mysql_run[@]}" --name "$container" "${mysql_storage[@]}" --env MYSQL_ALLOW_EMPTY_PASSWORD=yes --publish 127.0.0.1::3306 mysql:8.4 --innodb-buffer-pool-size=67108864 --table-open-cache=128 --table-definition-cache=512 --mysqlx=0 >/dev/null &
primary_start=$!
primary_code=0; wait "$primary_start" || primary_code=$?
node "$startup" stage "$T12_OUTPUT_DIR" primary-start "$primary_code" "$((SECONDS-started_at))"
if [[ "$primary_code" != 0 ]]; then exit 1; fi
port="$(docker port "$container" 3306/tcp | awk -F: 'NR==1 {print $NF}')"
if [[ "$mode" == --api-worker ]]; then
  node "$startup" wait-for-mysql "$T12_OUTPUT_DIR" "$port"
else
  wait_for_mysql() {
    local target_port="$1" label="$2" attempt
    for attempt in $(seq 1 60); do
      if pnpm --filter slide-api exec node "$startup" probe "$T12_OUTPUT_DIR" "$target_port" "$label" "$attempt"; then return 0; fi
      sleep 1
    done
    return 1
  }
  if ! wait_for_mysql "$port" primary; then echo 'Isolated T12 MySQL unavailable' >&2; exit 1; fi
fi
# Legacy suites also read DB_* directly. Bind them to this disposable server,
# never the host's default or configured platform database.
export DB_HOST=127.0.0.1 DB_PORT="$port" DB_USER=root DB_PASSWORD='' DB_NAME=slide_t12_isolated
export T06_TEST_MYSQL_PORT="$port" T06_TEST_MYSQL_PASSWORD=''
export INVESTIGATION_TEST_MYSQL_PORT="$port" INVESTIGATION_TEST_MYSQL_PASSWORD=''
export AGENT_RUN_TEST_MYSQL_PORT="$port" AGENT_RUN_TEST_MYSQL_PASSWORD='' T04_BROWSER_TEST=1
export AUTH_TEST_MYSQL_PORT="$port" AUTH_TEST_MYSQL_PASSWORD=''
export BUDGET_TEST_MYSQL_PORT="$port" BUDGET_TEST_MYSQL_PASSWORD=''
export TRIGGER_TEST_MYSQL_PORT="$port" TRIGGER_TEST_MYSQL_PASSWORD=''
export T08_TEST_MYSQL_PORT="$port" T08_TEST_MYSQL_PASSWORD=''
export T11_TEST_MYSQL_PORT="$port" T11_TEST_MYSQL_PASSWORD=''
if [[ "$mode" == --full || "$mode" == --api || "$mode" == --api-worker ]]; then
  # The full API candidate enables all existing MySQL gates on this exclusive
  # server. Suites requiring other resources still need their own fixtures.
  export MAX684_ACCEPTANCE=1 MAX684_MYSQL_HOST="$DB_HOST" MAX684_MYSQL_PORT="$DB_PORT"
  export MAX684_MYSQL_USER="$DB_USER" MAX684_MYSQL_PASSWORD="$DB_PASSWORD"
  export OPERATIONS_TEST_MYSQL_PORT="$port" OPERATIONS_TEST_MYSQL_PASSWORD=''
  export OPERATIONS_TEST_MYSQL_CONTAINER="$container"
  for prefix in REPORT CRON METRICS DELIVERY ALERT_EVENT APPROVAL SOURCE METRIC_QUALITY ANALYSIS INSTANCE_REMOVAL MAX242 HERTZBEAT_EVENT; do
    export "${prefix}_TEST_MYSQL_PORT=$port" "${prefix}_TEST_MYSQL_PASSWORD="
  done
fi
export JWT_SECRET_KEY="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
run_gate() {
  local name="$1" code=0; shift
  "$@" >"$T12_OUTPUT_DIR/$name.log" 2>&1 || code=$?
  node "$startup" stage "$T12_OUTPUT_DIR" "gate-$name" "$code" "$((SECONDS-started_at))"
  if [[ "$code" != 0 ]]; then tail -60 "$T12_OUTPUT_DIR/$name.log"; return "$code"; fi
  tail -8 "$T12_OUTPUT_DIR/$name.log"
}
if [[ "$mode" == --api-worker ]]; then
  if [[ -n "${T12_API_CHROMIUM_STATUS:-}" ]]; then
    while [[ ! -s "$T12_API_CHROMIUM_STATUS" ]]; do sleep 1; done
    if [[ "$(cat "$T12_API_CHROMIUM_STATUS")" != ready ]]; then
      echo 'Chromium installation failed for API worker' >&2
      exit 1
    fi
  fi
  api_args=(--maxWorkers=1 --reporter=default --reporter=json)
  if [[ "$#" != 0 ]]; then
    run_gate api pnpm --filter slide-api test "${api_args[@]}" --outputFile="$T12_OUTPUT_DIR/api.json" "$@"
  fi
  if [[ -n "${T12_API_RECOVERY_PATTERN:-}" ]]; then
    run_gate recovery pnpm --filter slide-api test "${api_args[@]}" --outputFile="$T12_OUTPUT_DIR/recovery.json" \
      --testNamePattern "$T12_API_RECOVERY_PATTERN" "$root/apps/db-ops-api/src/investigations/execution-recovery.mysql.test.ts"
  fi
  if [[ -n "${T12_API_CASE_FILE:-}" ]]; then
    run_gate cases pnpm --filter slide-api test "${api_args[@]}" --outputFile="$T12_OUTPUT_DIR/cases.json" \
      --testNamePattern "$T12_API_CASE_PATTERN" "$T12_API_CASE_FILE"
  fi
  exit 0
fi
if [[ "$mode" == --api ]]; then
  # CI splits this suite into eight parallel shards, each against its own
  # isolated MySQL server, plus one dedicated shard for the largest test file.
  # Unset keeps the single-process candidate for local/standalone use.
  api_args=(--maxWorkers=1 --reporter=default --reporter=json --outputFile="$T12_OUTPUT_DIR/api.json")
  if [[ "${T12_API_SHARD:-}" == exec ]]; then
    # Give the ~3.5-minute file its own shard so hash-ordered file blocks
    # cannot stack it behind another slow file.
    api_args+=(src/investigations/execution-recovery.mysql.test.ts)
  elif [[ -n "${T12_API_SHARD:-}" ]]; then
    api_args+=(--shard="$T12_API_SHARD/8" --exclude '**/execution-recovery.mysql.test.ts')
  fi
  run_gate api pnpm --filter slide-api test "${api_args[@]}"
  exit 0
fi
run_gate rollout "${rollout_args[@]}"
# CI owns SQL and browser coverage in separate jobs; standalone modes retain it.
if [[ "$mode" == --rollout || "$mode" == --rollout-standard ]]; then exit 0; fi
if [[ "$mode" == --full ]]; then
  run_gate agent-core pnpm --filter @slide/agent-core test
  run_gate api pnpm --filter slide-api test --maxWorkers=1
  run_gate frontend pnpm --filter slide-frontend test
  run_gate frontend-typecheck pnpm --filter slide-frontend typecheck
  run_gate frontend-build pnpm --filter slide-frontend build
  run_gate api-typecheck pnpm --filter slide-api typecheck
  run_gate contracts pnpm contracts:check
  run_gate matrix pnpm qualification:matrix
  run_gate security-agent pnpm security:agent
else
  run_gate investigation-sql pnpm --filter slide-api exec vitest run src/investigations src/adapter/__tests__/investigation-canonical.mysql.test.ts --maxWorkers=1
fi
run_gate browser pnpm --filter slide-frontend exec playwright test --config playwright.investigation.config.ts
if [[ "$mode" == --full ]]; then run_gate release-security pnpm release:security-gate; fi
echo 'T12 qualification complete; read raw reports and retained limitations before release.'
