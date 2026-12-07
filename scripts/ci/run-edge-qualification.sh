#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${RUNNER_TEMP:?}"

if [[ "${SLIDE_CI_LATENCY_FAST:-}" != 1 ]]; then
  if ! command -v certutil >/dev/null; then
    sudo apt-get update
    sudo apt-get install -y libnss3-tools
  fi
  bash scripts/qualification/install-ci-chromium.sh
  if ! pnpm --filter slide-frontend exec node --input-type=module -e \
    'import { chromium } from "@playwright/test"; const browser = await chromium.launch({ channel: "msedge" }); await browser.close();'; then
    pnpm --filter slide-frontend exec playwright install --with-deps msedge
  fi
fi

results="$PWD/frontend/test-results-edge-critical"
edge=(pnpm --filter slide-frontend exec playwright test --config playwright.edge-ci.config.ts --reporter=list,json)
login_env=(env)
fixture_dir="$results/investigation"
fixture_specs=(investigation-workspace.spec.ts investigation-tls.spec.ts)
lanes=(login investigation instance-query)

if [[ "${SLIDE_CI_SCHEMA_EFFICIENCY:-}" == 1 ]]; then
  tls_port="${CI_EDGE_TLS_MYSQL_PORT:-33306}"
  ports=("${DB_PORT:?}" "${MAX163_TEST_MYSQL_PORT:?}" "${CI_EDGE_FIXTURE_MYSQL_PORT:?}" "$tls_port")
  seen=' '
  for port in "${ports[@]}"; do
    if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ || "$seen" == *" $port "* ]] || (( port > 65535 )); then
      echo 'Edge qualification requires four distinct MySQL fixture ports.' >&2
      exit 2
    fi
    seen+="$port "
  done
  fixture_dir="$results/investigation/workspace"
  fixture_specs=(investigation-workspace.spec.ts)
  lanes+=(tls)
  # Self-hosted Vite fixtures scan upward from 5173. Keep the managed
  # server's strict listen port out of that range.
  login_env+=("QUALIFICATION_FRONTEND_PORT=${QUALIFICATION_FRONTEND_PORT:-15175}")
fi

# Concurrent Playwright loaders can read each other's partially written transforms
# when they share the default per-user cache.
QUALIFICATION_CANCELLATION_E2E=0 QUALIFICATION_VITE_CACHE_DIR="$RUNNER_TEMP/edge-login-vite" \
  PWTEST_CACHE_DIR="$RUNNER_TEMP/edge-login-playwright" \
  PLAYWRIGHT_JSON_OUTPUT_FILE="$results/login/results.json" \
  "${login_env[@]}" "${edge[@]}" release-critical-paths.spec.ts --output="$results/login" &
pids=("$!")

PLAYWRIGHT_MANAGED_ENV=0 T06_TEST_MYSQL_PORT="${CI_EDGE_FIXTURE_MYSQL_PORT:?}" \
  QUALIFICATION_VITE_CACHE_DIR="$RUNNER_TEMP/edge-fixture-vite" \
  PWTEST_CACHE_DIR="$RUNNER_TEMP/edge-fixture-playwright" \
  PLAYWRIGHT_JSON_OUTPUT_FILE="$fixture_dir/results.json" \
  "${edge[@]}" "${fixture_specs[@]}" --output="$fixture_dir" &
pids+=("$!")

QUALIFICATION_VITE_CACHE_DIR="$RUNNER_TEMP/instance-query-vite" \
  PWTEST_CACHE_DIR="$RUNNER_TEMP/instance-query-playwright" \
  PLAYWRIGHT_JSON_OUTPUT_FILE="$results/instance-query/results.json" \
  pnpm --filter slide-frontend exec playwright test --config playwright.instance-query.config.ts --reporter=list,json &
pids+=("$!")

if [[ "${SLIDE_CI_SCHEMA_EFFICIENCY:-}" == 1 ]]; then
  # TLS and workspace each initialize a full schema, and MySQL's migration
  # lock is server-wide. Give them independent servers and output paths.
  tls_dir="$results/investigation/tls"
  PLAYWRIGHT_MANAGED_ENV=0 T06_TEST_MYSQL_PORT="$tls_port" \
    QUALIFICATION_VITE_CACHE_DIR="$RUNNER_TEMP/edge-tls-vite" \
    PWTEST_CACHE_DIR="$RUNNER_TEMP/edge-tls-playwright" \
    PLAYWRIGHT_JSON_OUTPUT_FILE="$tls_dir/results.json" \
    "${edge[@]}" investigation-tls.spec.ts --output="$tls_dir" &
  pids+=("$!")
fi

result=0
for index in "${!pids[@]}"; do
  status=0
  wait "${pids[$index]}" || status=$?
  printf 'Edge qualification %s exit=%s\n' "${lanes[$index]}" "$status"
  if (( status != 0 )); then result=1; fi
done
exit "$result"
