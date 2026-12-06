#!/usr/bin/env bash
set -euo pipefail

suite="${1:-}"
leg="${2:-}"
legs=2
if [[ "${SLIDE_CI_LATENCY_FAST:-}" == 1 ]]; then legs=4; fi
if [[ $# != 2 || ! "$leg" =~ ^[1-4]$ || "$leg" -gt "$legs" || ! "$suite" =~ ^(audit|workspace)$ ]]; then
  echo "Usage: run-browser-shards.sh audit|workspace 1..$legs" >&2
  exit 2
fi

cd "$(dirname "$0")/../.."
scratch="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/slide-browser-shards.XXXXXX")"
audit_vite_pid=''
cleanup() {
  if [[ -n "$audit_vite_pid" ]]; then
    kill "$audit_vite_pid" 2>/dev/null || true
    wait "$audit_vite_pid" 2>/dev/null || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT

if [[ "$suite" == audit ]]; then
  output_root="$PWD/frontend/test-results-audit"
  command=(pnpm --filter slide-frontend test:browser)
  workers=3
  audit_base_port="${AUDIT_BROWSER_PORT:-5186}"
else
  output_root="$PWD/frontend/test-results-investigation"
  command=(pnpm --filter slide-frontend exec playwright test --config playwright.investigation.config.ts)
  workers=2
fi
if (( legs == 4 )); then workers=2; fi
shards="$((legs * workers))"
if [[ "$suite" == audit ]] && { [[ ! "$audit_base_port" =~ ^[1-9][0-9]{0,4}$ ]] || (( audit_base_port > 65536 - shards )); }; then
  echo "AUDIT_BROWSER_PORT must allow $shards consecutive valid ports" >&2
  exit 2
fi
if [[ "$suite" == workspace && "$legs" -eq 4 ]]; then
  primary_mysql_port="${T06_TEST_MYSQL_PORT:-}"
  second_mysql_port="${WORKSPACE_SECOND_MYSQL_PORT:-}"
  if [[ ! "$primary_mysql_port" =~ ^[1-9][0-9]{0,4}$ || ! "$second_mysql_port" =~ ^[1-9][0-9]{0,4}$ ]] ||
    (( primary_mysql_port > 65535 || second_mysql_port > 65535 || primary_mysql_port == second_mysql_port )); then
    echo 'The optimized Workspace runner needs two distinct MySQL ports' >&2
    exit 2
  fi
fi

inventory="$scratch/inventory.json"
PLAYWRIGHT_JSON_OUTPUT_FILE="$inventory" "${command[@]}" --list --reporter=json >"$scratch/discovery.log" 2>&1 || {
  cat "$scratch/discovery.log" >&2
  exit 1
}
planner=scripts/qualification/browser-shard-plan.mjs
node "$planner" plan "$suite" "$shards" "$inventory" "$scratch"

if [[ "$suite" == audit && "$legs" -eq 4 ]]; then
  # Each Playwright process has its own browser contexts and output path.
  # The read-only audit page and its Vite module cache can share one server.
  export AUDIT_BROWSER_PORT="$((audit_base_port + leg - 1))" AUDIT_VITE_EXTERNAL=1
  (
    cd frontend
    export QUALIFICATION_VITE_CACHE_DIR="$scratch/audit-vite"
    exec node node_modules/vite/bin/vite.js --host 127.0.0.1 --port "$AUDIT_BROWSER_PORT" --strictPort
  ) >"$scratch/audit-vite.log" 2>&1 &
  audit_vite_pid=$!
  ready=0
  for ((attempt=0; attempt<100; attempt++)); do
    if ! kill -0 "$audit_vite_pid" 2>/dev/null; then break; fi
    if grep -q 'ready in' "$scratch/audit-vite.log" \
      && curl --fail --silent --max-time 1 "http://127.0.0.1:$AUDIT_BROWSER_PORT/" >/dev/null; then
      ready=1
      break
    fi
    sleep 0.2
  done
  if (( ready == 0 )); then
    cat "$scratch/audit-vite.log" >&2
    exit 1
  fi
fi

run_shard() (
  shard="$1"
  output="$output_root/shard-$shard"
  export PLAYWRIGHT_JSON_OUTPUT_FILE="$output/results.json"
  export MAX157_OUTPUT_DIR="$output/max157-ui-acceptance"
  export QUALIFICATION_BROWSER_OUTPUT_DIR="$output"
  export QUALIFICATION_VITE_CACHE_DIR="$scratch/vite-$shard"
  if [[ "$suite" == audit && "$legs" -ne 4 ]]; then export AUDIT_BROWSER_PORT="$((audit_base_port + shard - 1))"; fi
  if [[ "$suite" == workspace && "$legs" -eq 4 ]]; then
    mysql_port="$primary_mysql_port"
    if (( shard != first )); then mysql_port="$second_mysql_port"; fi
    export T06_TEST_MYSQL_PORT="$mysql_port" T11_TEST_MYSQL_PORT="$mysql_port"
  fi
  "${command[@]}" --test-list="$scratch/shard-$shard.list" --workers=1 --output="$output" --reporter=line,json
  if [[ ! -s "$PLAYWRIGHT_JSON_OUTPUT_FILE" ]]; then
    printf '%s shard %d did not write its JSON results\n' "$suite" "$shard" >&2
    exit 1
  fi
  node "$planner" verify "$scratch/shard-$shard.ids.json" "$PLAYWRIGHT_JSON_OUTPUT_FILE"
)

first="$(((leg - 1) * workers + 1))"
last="$((leg * workers))"
pids=()
for (( shard=first; shard<=last; shard++ )); do
  run_shard "$shard" &
  pids+=("$!")
done

result=0
for (( shard=first; shard<=last; shard++ )); do
  status=0
  wait "${pids[shard-first]}" || status=$?
  printf '%s shard %d: exit %d\n' "$suite" "$shard" "$status"
  if (( result == 0 )); then result="$status"; fi
done
exit "$result"
