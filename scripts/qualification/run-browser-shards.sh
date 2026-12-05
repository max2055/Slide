#!/usr/bin/env bash
set -euo pipefail

suite="${1:-}"
leg="${2:-}"
if [[ $# != 2 || ! "$leg" =~ ^[12]$ || ! "$suite" =~ ^(audit|workspace)$ ]]; then
  echo 'Usage: run-browser-shards.sh audit|workspace 1|2' >&2
  exit 2
fi

cd "$(dirname "$0")/../.."
scratch="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/slide-browser-shards.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT

if [[ "$suite" == audit ]]; then
  output_root="$PWD/frontend/test-results-audit"
  command=(pnpm --filter slide-frontend test:browser)
  audit_base_port="${AUDIT_BROWSER_PORT:-5186}"
  if [[ ! "$audit_base_port" =~ ^[1-9][0-9]{0,4}$ ]] || (( audit_base_port > 65532 )); then
    echo 'AUDIT_BROWSER_PORT must allow four consecutive valid ports' >&2
    exit 2
  fi
else
  output_root="$PWD/frontend/test-results-investigation"
  command=(pnpm --filter slide-frontend exec playwright test --config playwright.investigation.config.ts)
fi

run_shard() (
  shard="$1"
  output="$output_root/shard-$shard"
  export PLAYWRIGHT_JSON_OUTPUT_FILE="$output/results.json"
  export MAX157_OUTPUT_DIR="$output/max157-ui-acceptance"
  export QUALIFICATION_BROWSER_OUTPUT_DIR="$output"
  export QUALIFICATION_VITE_CACHE_DIR="$scratch/vite-$shard"
  if [[ "$suite" == audit ]]; then export AUDIT_BROWSER_PORT="$((audit_base_port + shard - 1))"; fi
  "${command[@]}" --shard="$shard/4" --workers=1 --output="$output" --reporter=line,json
  if [[ ! -s "$PLAYWRIGHT_JSON_OUTPUT_FILE" ]]; then
    printf '%s shard %d did not write its JSON results\n' "$suite" "$shard" >&2
    exit 1
  fi
)

first="$((leg * 2 - 1))"
second="$((first + 1))"
run_shard "$first" &
first_pid=$!
run_shard "$second" &
second_pid=$!
first_status=0
second_status=0
wait "$first_pid" || first_status=$?
wait "$second_pid" || second_status=$?
printf '%s shard %d: exit %d; shard %d: exit %d\n' "$suite" "$first" "$first_status" "$second" "$second_status"
if (( first_status != 0 )); then exit "$first_status"; fi
exit "$second_status"
