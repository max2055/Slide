#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${RUNNER_TEMP:?}"
: "${GITHUB_RUN_ID:?}"
: "${GITHUB_RUN_ATTEMPT:?}"
state="$RUNNER_TEMP/slide-browser-databases"
owner="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"

if [[ "${1:-}" == cleanup ]]; then
  result=0
  shopt -s nullglob
  for file in "$state"/*.id; do
    read -r id < "$file" || { result=1; continue; }
    if [[ ! "$id" =~ ^[0-9a-f]{64}$ ]] || [[ "$(docker inspect --format '{{index .Config.Labels "slide.ci.browser"}}' "$id")" != "$owner" ]]; then
      echo 'Refusing to clean up a database outside this CI attempt.' >&2
      result=1
      continue
    fi
    docker rm --force --volumes "$id" >/dev/null || result=1
  done
  exit "$result"
fi

case "${1:-}" in
  tls-auth|runtime|feedback-streaming|bootstrap) mysql_ports=(3306) ;;
  sql-cron|bootstrap-upgrade) mysql_ports=(3306 13306) ;;
  edge) mysql_ports=(3306 13306 23306) ;;
  runtime-upgrade|sql-cron-feedback)
    if [[ "${SLIDE_CI_FIXTURE_REUSE:-}" != 1 ]]; then
      echo 'Grouped browser qualification requires SLIDE_CI_FIXTURE_REUSE=1' >&2
      exit 64
    fi
    mysql_ports=(3306 13306 23306)
    ;;
  *) echo 'Expected an isolated browser qualification group.' >&2; exit 64 ;;
esac
group="$1"
if [[ "$group" == bootstrap && "${SLIDE_CI_LATENCY_FAST:-}" == 1 ]]; then
  mysql_ports+=(13306)
fi
mysql_create=(docker create --label "slide.ci.browser=$owner" --env MYSQL_ROOT_PASSWORD)
if [[ "$group" == edge && "${SLIDE_CI_SCHEMA_EFFICIENCY:-}" == 1 ]]; then
  mysql_ports+=(33306)
  # These containers live for a single browser run. Keep MySQL's normal
  # settings while avoiding runner disk writes during repeated schema setup.
  mysql_create+=(--tmpfs /var/lib/mysql:rw,size=512m)
fi
mkdir -p "$state"
export MYSQL_ROOT_PASSWORD="${DB_PASSWORD:?}"

wait_mysql() {
  local port="$1" id check
  id="$("${mysql_create[@]}" --publish "$port:3306" mysql:8.4)" || return
  printf '%s\n' "$id" > "$state/mysql-$port.id"
  docker start "$id" >/dev/null || return
  for ((check=0; check<60; check++)); do
    if docker exec --env MYSQL_PWD="$MYSQL_ROOT_PASSWORD" "$id" mysql --protocol=tcp \
      -h 127.0.0.1 -u root -e 'SELECT 1' >/dev/null 2>&1; then
      return
    fi
    sleep 1
  done
  echo "MySQL 8.4 did not accept an authenticated query on runner port $port." >&2
  return 1
}

wait_postgres() {
  local id check
  export POSTGRES_PASSWORD="${QUALIFICATION_PG_PASSWORD:?}" POSTGRES_DB="${QUALIFICATION_PG_DATABASE:?}"
  id="$(docker create --label "slide.ci.browser=$owner" --env POSTGRES_PASSWORD --env POSTGRES_DB \
    --publish 15432:5432 postgres:16)" || return
  printf '%s\n' "$id" > "$state/postgres-15432.id"
  docker start "$id" >/dev/null || return
  for ((check=0; check<60; check++)); do
    if docker exec --env PGPASSWORD="$POSTGRES_PASSWORD" "$id" psql -h 127.0.0.1 \
      -U postgres -d "$POSTGRES_DB" -c 'SELECT 1' >/dev/null 2>&1; then
      return
    fi
    sleep 1
  done
  echo 'PostgreSQL 16 did not accept an authenticated query.' >&2
  return 1
}

prepare_mysql() {
  local port pid result=0 pids=()
  docker pull mysql:8.4 || return
  for port in "${mysql_ports[@]}"; do
    wait_mysql "$port" &
    pids+=("$!")
  done
  for pid in "${pids[@]}"; do wait "$pid" || result=1; done
  return "$result"
}

prepare_dependencies() {
  pnpm install --frozen-lockfile || return
  case "$group" in
    bootstrap|bootstrap-upgrade) return ;;
    tls-auth|edge)
      if ! command -v certutil >/dev/null; then
        sudo apt-get update && sudo apt-get install -y libnss3-tools || return
      fi
      ;;
  esac
  SLIDE_CI_LATENCY_FAST=1 bash scripts/qualification/install-ci-chromium.sh || return
  if [[ "$group" == edge ]] && ! pnpm --filter slide-frontend exec node --input-type=module -e \
    'import { chromium } from "@playwright/test"; const browser = await chromium.launch({ channel: "msedge" }); await browser.close();'; then
    pnpm --filter slide-frontend exec playwright install --with-deps msedge || return
  fi
}

prepare_dependencies &
pids=("$!")
prepare_mysql &
pids+=("$!")
if [[ "$group" == sql-cron || "$group" == sql-cron-feedback ]]; then
  (docker pull postgres:16 && wait_postgres) &
  pids+=("$!")
fi
result=0
for pid in "${pids[@]}"; do wait "$pid" || result=1; done
exit "$result"
