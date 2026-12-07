#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${WORKSPACE_MYSQL_CONTAINER:?}"
: "${WORKSPACE_MYSQL_PASSWORD:?}"
: "${GITHUB_ENV:?}"

prepare_mysql() {
  local container="$1" port_variable="$2"
  local check mapping port started=$SECONDS
  local mysql_run=(docker run --detach --name "$container")
  if [[ "${SLIDE_CI_LATENCY_FAST:-}" == 1 ]]; then
    # Keep MySQL's settings and app restart coverage on a disposable data directory.
    mysql_run+=(--memory=1536m --tmpfs /var/lib/mysql:rw,size=768m)
  fi
  "${mysql_run[@]}" \
    --env MYSQL_ROOT_PASSWORD="$WORKSPACE_MYSQL_PASSWORD" \
    --publish 127.0.0.1::3306 mysql:8.4 >/dev/null || return

  for ((check=0; check<50; check++)); do
    if docker exec --env MYSQL_PWD="$WORKSPACE_MYSQL_PASSWORD" "$container" \
      mysql --protocol=tcp -h 127.0.0.1 -u root -e 'SELECT 1' >/dev/null 2>&1; then
      mapping="$(docker port "$container" 3306/tcp)" || return
      port="${mapping##*:}"
      if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]]; then
        echo 'Workspace MySQL did not publish a loopback port.' >&2
        return 1
      fi
      printf '%s=%s\n' "$port_variable" "$port" >> "$GITHUB_ENV"
      printf 'Workspace MySQL (%s) ready in %ss\n' "$port_variable" "$((SECONDS - started))"
      return
    fi
    sleep 2
  done

  printf 'Workspace MySQL (%s) did not accept an authenticated query.\n' "$port_variable" >&2
  docker logs --tail 40 "$container" >&2 || true
  return 1
}

prepare_databases() {
  if [[ "${SLIDE_CI_LATENCY_FAST:-}" != 1 ]]; then
    prepare_mysql "$WORKSPACE_MYSQL_CONTAINER" WORKSPACE_MYSQL_PORT
    return
  fi

  # The migration ledger lock is scoped to the server, even for distinct schemas.
  docker image inspect mysql:8.4 >/dev/null 2>&1 || docker pull mysql:8.4 || return
  local primary secondary status=0
  prepare_mysql "$WORKSPACE_MYSQL_CONTAINER" WORKSPACE_MYSQL_PORT &
  primary=$!
  prepare_mysql "${WORKSPACE_MYSQL_CONTAINER}-2" WORKSPACE_SECOND_MYSQL_PORT &
  secondary=$!
  wait "$primary" || status=1
  wait "$secondary" || status=1
  return "$status"
}

prepare_dependencies() {
  pnpm install --frozen-lockfile || return
  if [[ "${SLIDE_CI_SCHEMA_EFFICIENCY:-}" != 1 ]]; then
    bash scripts/qualification/install-ci-chromium.sh
    return
  fi

  local chromium planner status=0
  bash scripts/qualification/install-ci-chromium.sh &
  chromium=$!
  WORKSPACE_BROWSER_PLAN_DIR="$workspace_plan_dir" SLIDE_CI_FIXTURE_FAST=1 \
    bash scripts/qualification/run-browser-shards.sh workspace prepare &
  planner=$!
  wait "$chromium" || status=1
  wait "$planner" || status=1
  return "$status"
}

workspace_plan_dir=''
if [[ "${SLIDE_CI_SCHEMA_EFFICIENCY:-}" == 1 ]]; then
  workspace_plan_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/slide-workspace-browser-plan.XXXXXX")"
fi
prepare_databases &
mysql=$!
result=0
prepare_dependencies || result=1
wait "$mysql" || result=1
if [[ -n "$workspace_plan_dir" ]]; then
  if (( result == 0 )); then
    printf 'WORKSPACE_BROWSER_PLAN_DIR=%s\n' "$workspace_plan_dir" >> "$GITHUB_ENV"
  else
    rm -rf "$workspace_plan_dir"
  fi
fi
exit "$result"
