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
trap 'rm -rf "$scratch"' EXIT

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

inventory="$scratch/inventory.json"
PLAYWRIGHT_JSON_OUTPUT_FILE="$inventory" "${command[@]}" --list --reporter=json >"$scratch/discovery.log" 2>&1 || {
  cat "$scratch/discovery.log" >&2
  exit 1
}
planner=scripts/qualification/browser-shard-plan.mjs
node "$planner" plan "$suite" "$shards" "$inventory" "$scratch"

run_shard() (
  shard="$1"
  output="$output_root/shard-$shard"
  export PLAYWRIGHT_JSON_OUTPUT_FILE="$output/results.json"
  export MAX157_OUTPUT_DIR="$output/max157-ui-acceptance"
  export QUALIFICATION_BROWSER_OUTPUT_DIR="$output"
  export QUALIFICATION_VITE_CACHE_DIR="$scratch/vite-$shard"
  if [[ "$suite" == audit ]]; then export AUDIT_BROWSER_PORT="$((audit_base_port + shard - 1))"; fi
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
