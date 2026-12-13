#!/usr/bin/env bash
set -euo pipefail
# The actual operator CLI writes its durable audit to the project's fixed
# artifact root. Provision that same root on disposable Linux GitHub runners;
# macOS uses the existing authorized output directory without changing it.
if [[ "${GITHUB_ACTIONS:-}" == "true" && "${RUNNER_OS:-}" == "Linux" ]]; then
  sudo install -d -o "$(id -u)" -g "$(id -g)" /Users/max/Coding/40-Slide/outputs
fi
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
fast="${SLIDE_CI_LATENCY_FAST:-}"
suites=(events workflow composition)
suite_file() {
  case "$1" in
    events) echo "src/monitoring/hertzbeat/events.mysql.test.ts" ;;
    workflow) echo "src/investigations/workflow.mysql.test.ts" ;;
    composition) echo "src/operations/composition.mysql.test.ts" ;;
    *) echo "Unknown suite: $1" >&2; exit 64 ;;
  esac
}

run_source() (
  label="$1"
  shift
  began=$SECONDS
  container="slide-v23-source-ci-${RANDOM}-${RANDOM}-$label"
  container_started=0
  probe_dir=''
  cleanup() {
    local command_exit=$? cleanup_exit=0
    trap - EXIT
    if [[ "$container_started" == 1 ]]; then docker stop "$container" >/dev/null || cleanup_exit=$?; fi
    if [[ -n "$probe_dir" ]]; then rm -rf "$probe_dir" || cleanup_exit=1; fi
    printf '[v23-source] %s command_exit=%s cleanup_exit=%s elapsed=%ss\n' \
      "$label" "$command_exit" "$cleanup_exit" "$((SECONDS - began))"
    if [[ "$command_exit" != 0 ]]; then exit "$command_exit"; fi
    exit "$cleanup_exit"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  storage=()
  if [[ "$fast" == 1 ]]; then
    # These suites exercise application state inside a running MySQL server.
    # Preserve MySQL transaction settings and discard each fixture after use.
    storage=(--memory=1024m --tmpfs /var/lib/mysql:rw,size=640m)
  fi
  docker run --detach --rm --name "$container" --label com.slide.v23.source=ci \
    ${storage[@]+"${storage[@]}"} --env MYSQL_ALLOW_EMPTY_PASSWORD=yes --publish 127.0.0.1::3306 mysql:8.4 >/dev/null
  container_started=1
  port="$(docker port "$container" 3306/tcp | awk -F: 'NR==1 {print $NF}')"
  if [[ "$fast" == 1 ]]; then
    probe_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/slide-v23-mysql.XXXXXX")"
    if ! node scripts/qualification/t12-startup.mjs wait-for-mysql "$probe_dir" "$port"; then
      if [[ -f "$probe_dir/startup.jsonl" ]]; then tail -6 "$probe_dir/startup.jsonl" >&2; fi
      exit 1
    fi
  else
    stable=0
    for _ in $(seq 1 60); do
      if V23_SOURCE_TEST_MYSQL_PORT="$port" pnpm --filter slide-api exec node --input-type=module -e \
        'import mysql from "mysql2/promise"; const c=await mysql.createConnection({host:"127.0.0.1",port:Number(process.env.V23_SOURCE_TEST_MYSQL_PORT),user:"root",password:""}); await c.query("SELECT 1"); await c.end();' >/dev/null 2>&1; then
        stable=$((stable+1))
        if [[ "$stable" -ge 3 ]]; then break; fi
      else stable=0
      fi
      sleep 1
    done
    if [[ "$stable" -lt 3 ]]; then exit 1; fi
  fi
  V23_SOURCE_TEST_MYSQL_PORT="$port" \
  HERTZBEAT_EVENT_TEST_MYSQL_PORT="$port" HERTZBEAT_EVENT_TEST_MYSQL_PASSWORD="" \
  T11_TEST_MYSQL_PORT="$port" T11_TEST_MYSQL_PASSWORD="" \
  MAX242_TEST_MYSQL_PORT="$port" MAX242_TEST_MYSQL_PASSWORD="" \
  OPERATIONS_TEST_MYSQL_PORT="$port" OPERATIONS_TEST_MYSQL_PASSWORD="" \
  AGENT_RUN_TEST_MYSQL_PORT="$port" AGENT_RUN_TEST_MYSQL_PASSWORD="" \
  pnpm --filter slide-api exec vitest run --no-file-parallelism "$@"
)

if [[ "$fast" != 1 ]]; then
  # MAX-413: schemas on one server share the migration advisory lock.
  files=()
  for suite in "${suites[@]}"; do files+=("$(suite_file "$suite")"); done
  run_source all "${files[@]}"
  exit
fi

# Each fast suite has its own server and migration lock. Start and clean up
# all suites independently, including when a sibling fails or is cancelled.
set -m
pids=()
interrupt() {
  local code="$1" pid
  trap '' INT TERM
  for pid in ${pids[@]+"${pids[@]}"}; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" 2>/dev/null || true; done
  exit "$code"
}
trap 'interrupt 130' INT
trap 'interrupt 143' TERM
for suite in "${suites[@]}"; do
  run_source "$suite" "$(suite_file "$suite")" &
  pids+=("$!")
done
result=0
for pid in "${pids[@]}"; do
  code=0
  wait "$pid" || code=$?
  if (( result == 0 )); then result=$code; fi
done
exit "$result"
