#!/usr/bin/env bash
password="${QUALIFICATION_MYSQL_PASSWORD:?QUALIFICATION_MYSQL_PASSWORD must be explicitly injected}"
set -euo pipefail

scenario="${1:-}"
case "$scenario" in
  bootstrap-upgrade|failover|backup-restore|stability|startup-negative|alert-rca|agent-run-failure|agent-run-cancel|collection-schedule|server-collector-failures|health-truth|workflow-catalog|adapter-uat|oracle-adapter-uat|email-delivery) ;;
  *) echo "usage: $0 {bootstrap-upgrade|failover|backup-restore|stability|startup-negative|alert-rca|agent-run-failure|agent-run-cancel|collection-schedule|server-collector-failures|health-truth|workflow-catalog|adapter-uat|oracle-adapter-uat|email-delivery}" >&2; exit 64 ;;
esac

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
container="${QUALIFICATION_MYSQL_CONTAINER:-mysql}"
host="${QUALIFICATION_MYSQL_HOST:-127.0.0.1}"
port="${QUALIFICATION_MYSQL_PORT:-3306}"
user="${QUALIFICATION_MYSQL_USER:-root}"
run_id="$(date +%Y%m%d%H%M%S)-$RANDOM"
database="slide_qualification_existing_${run_id//-/}"
restore_database="${database}_restore"
backup="" server_pid=""

mysql_exec() { docker exec -e "MYSQL_PWD=$password" "$container" mysql -u"$user" "$@"; }
drop_database() {
  local name="$1"
  if [[ "$name" != slide_qualification_existing_* ]]; then echo "refusing to drop non-qualification database: $name" >&2; return 1; fi
  mysql_exec -e "DROP DATABASE IF EXISTS \`$name\`"
}
cleanup() {
  if [[ -n "$server_pid" ]] && kill -0 "$server_pid" 2>/dev/null; then kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; fi
  if [[ -n "$backup" ]]; then rm -f "$backup"; fi
  drop_database "$restore_database" >/dev/null 2>&1 || true
  drop_database "$database" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

if ! docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null | grep -qx true; then
  echo "existing MySQL container is not running: $container" >&2; exit 1
fi
mysql_exec -e 'SELECT 1' >/dev/null
mysql_exec -e "CREATE DATABASE \`$database\` DEFAULT CHARACTER SET utf8mb4"

run_init() { DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" pnpm --filter slide-api exec tsx init-db.ts; }
run_assertion() { local assertion="$1" target_db="$2"; shift 2; DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$target_db" pnpm --filter slide-api exec tsx "$assertion" "$@"; }

assert_process_rejects_startup() {
  local label="$1" expected_pattern="$2" forbidden_pattern="$3" log status=0; shift 3
  log="$(mktemp "${TMPDIR:-/tmp}/slide-qualification-${label}.XXXXXX")"
  set +e; "$@" >"$log" 2>&1; status=$?; set -e
  if [[ "$status" -eq 0 ]]; then cat "$log" >&2; rm -f "$log"; echo "qualification $label unexpectedly started successfully" >&2; return 1; fi
  if grep -Eq "Schema migration ledger is current|Agent Engine 已启动|Server listening" "$log"; then
    cat "$log" >&2; rm -f "$log"; echo "qualification $label reached listener or worker initialization" >&2; return 1
  fi
  if [[ -n "$forbidden_pattern" ]] && grep -Eq "$forbidden_pattern" "$log"; then
    cat "$log" >&2; rm -f "$log"; echo "qualification $label failed for an unexpected earlier reason (matched: $forbidden_pattern)" >&2; return 1
  fi
  if [[ -n "$expected_pattern" ]] && ! grep -Eq "$expected_pattern" "$log"; then
    cat "$log" >&2; rm -f "$log"; echo "qualification $label did not report expected rejection pattern: $expected_pattern" >&2; return 1
  fi
  rm -f "$log"
}

run_init
if [[ "$scenario" == "bootstrap-upgrade" ]]; then run_init; fi
run_assertion ../../tests/qualification/assert-bootstrap.ts "$database"

case "$scenario" in
  failover|stability|alert-rca|agent-run-failure|agent-run-cancel|collection-schedule|server-collector-failures|health-truth|adapter-uat|oracle-adapter-uat)
    run_assertion "../../tests/qualification/assert-${scenario}.ts" "$database" ;;
  backup-restore)
    backup="$(mktemp "${TMPDIR:-/tmp}/slide-qualification-backup.XXXXXX")"
    run_assertion ../../tests/qualification/assert-backup-restore.ts "$database" seed
    docker exec -e "MYSQL_PWD=$password" "$container" mysqldump --single-transaction --set-gtid-purged=OFF -u"$user" "$database" > "$backup"
    mysql_exec -e "CREATE DATABASE \`$restore_database\` DEFAULT CHARACTER SET utf8mb4"
    docker exec -i -e "MYSQL_PWD=$password" "$container" mysql -u"$user" "$restore_database" < "$backup"
    run_assertion ../../tests/qualification/assert-backup-restore.ts "$restore_database" verify ;;
  email-delivery)
    if [[ -z "${QUALIFICATION_SMTP_TO:-}" || -z "${QUALIFICATION_SMTP_PASSWORD:-}" ]]; then
      echo "email-delivery requires QUALIFICATION_SMTP_TO and QUALIFICATION_SMTP_PASSWORD" >&2; exit 64
    fi
    ephem_enc="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
    ENCRYPTION_KEY="$ephem_enc" run_assertion ../../tests/qualification/assert-email-delivery.ts "$database" ;;
  workflow-catalog)
    declare -a active_ids=() retired_ids=()
    enqueue_workflow_job() {
      local job_id; job_id="$(uuidgen | tr '[:upper:]' '[:lower:]')"
      mysql_exec "$database" -e "INSERT INTO workflow_jobs (id, job_type, schema_version, payload, idempotency_key, max_attempts, available_at) VALUES ('$job_id', '$1', 1, '$2', 'qualification-$1-$run_id', 1, UTC_TIMESTAMP())"
      if [[ "${3:-active}" == "retired" ]]; then retired_ids+=("$job_id"); else active_ids+=("$job_id"); fi
    }
    enqueue_workflow_job capacity.collect '{}' active
    enqueue_workflow_job baseline.cleanup '{}' active
    enqueue_workflow_job alert.evaluate '{}' active
    enqueue_workflow_job report.schedule '{}' active
    enqueue_workflow_job notification.dispatch '{}' retired
    enqueue_workflow_job notification.deliver '{\"alertId\":0,\"channelId\":0}' retired
    enqueue_workflow_job report.notify '{\"reportId\":1,\"channelId\":1}' active
    active_sql="$(printf "'%s'," "${active_ids[@]}")"; active_sql="${active_sql%,}"
    retired_sql="$(printf "'%s'," "${retired_ids[@]}")"; retired_sql="${retired_sql%,}"
    log="$(mktemp "${TMPDIR:-/tmp}/slide-qualification-workflow.XXXXXX")"
    wf_jwt="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
    wf_enc="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
    wf_pw="$(node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')"
    env NODE_ENV=development PORT=3004 AGENT_WS_PORT=28891 DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" \
      JWT_SECRET_KEY="$wf_jwt" ENCRYPTION_KEY="$wf_enc" INITIAL_ADMIN_USERNAME=qualification INITIAL_ADMIN_PASSWORD="$wf_pw" \
      pnpm --filter slide-api exec tsx server.ts >"$log" 2>&1 &
    server_pid=$!; completed=0
    for _ in {1..30}; do
      completed="$(mysql_exec "$database" -N -e "SELECT COUNT(*) FROM workflow_jobs WHERE id IN ($active_sql) AND state = 'completed'")"
      if [[ "$completed" -eq "${#active_ids[@]}" ]]; then break; fi
      sleep 1
    done
    if [[ "$completed" -ne "${#active_ids[@]}" ]]; then cat "$log" >&2; rm -f "$log"; echo "workflow catalog qualification did not complete all controlled jobs (completed=$completed expected=${#active_ids[@]})" >&2; exit 1; fi
    retired_unclaimed="$(mysql_exec "$database" -N -e "SELECT COUNT(*) FROM workflow_jobs WHERE id IN ($retired_sql) AND state = 'queued' AND attempts = 0")"
    if [[ "$retired_unclaimed" -ne "${#retired_ids[@]}" ]]; then cat "$log" >&2; rm -f "$log"; echo "workflow catalog qualification unexpectedly claimed retired alert notification jobs (unclaimed=$retired_unclaimed expected=${#retired_ids[@]})" >&2; exit 1; fi
    report_skips="$(mysql_exec "$database" -N -e "SELECT COUNT(*) FROM notification_delivery_states d JOIN workflow_jobs j ON BINARY j.id = BINARY d.workflow_job_id WHERE j.idempotency_key = 'qualification-report.notify-$run_id' AND d.kind = 'report' AND d.state = 'skipped' AND d.error_code = 'DELIVERY_SOURCE_UNAVAILABLE'")"
    if [[ "$report_skips" -ne 1 ]]; then cat "$log" >&2; rm -f "$log"; echo "workflow catalog qualification did not persist the unavailable report notification skip (count=$report_skips)" >&2; exit 1; fi
    kill "$server_pid"; wait "$server_pid" || true; server_pid=""; rm -f "$log" ;;
  startup-negative)
    jwt="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
    enc="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
    pw="$(node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')"
    base_env=(env NODE_ENV=production PORT=3004 AGENT_WS_PORT=28891 DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" ENCRYPTION_KEY="$enc" INITIAL_ADMIN_USERNAME=qualification INITIAL_ADMIN_PASSWORD="$pw")
    assert_process_rejects_startup weak-production-secret "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError" "HERTZBEAT_MONITORING_SOURCE_REQUIRED|LEGACY_SLIDE_MONITORING_REMOVED|数据库连接成功" \
      "${base_env[@]}" JWT_SECRET_KEY=secret pnpm --filter slide-api exec tsx server.ts
    assert_process_rejects_startup legacy-monitoring-cutover-flag "LEGACY_SLIDE_MONITORING_REMOVED" "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError" \
      "${base_env[@]}" SLIDE_HERTZBEAT_MONITORING_CUTOVER=false JWT_SECRET_KEY="$jwt" pnpm --filter slide-api exec tsx server.ts
    assert_process_rejects_startup legacy-metrics-collection-flag "LEGACY_SLIDE_MONITORING_REMOVED" "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError" \
      "${base_env[@]}" METRICS_COLLECTION_ENABLED=true JWT_SECRET_KEY="$jwt" pnpm --filter slide-api exec tsx server.ts
    mysql_exec "$database" -e "UPDATE app_schema_migrations SET status = 'running', error = 'qualification interrupted migration' WHERE migration_id = '043_approval_execution_state_parity.sql'"
    assert_process_rejects_startup interrupted-migration "043_approval_execution_state_parity\.sql|interrupted|running" "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError|HERTZBEAT_MONITORING_SOURCE_REQUIRED|LEGACY_SLIDE_MONITORING_REMOVED" \
      "${base_env[@]}" JWT_SECRET_KEY="$jwt" pnpm --filter slide-api exec tsx server.ts
    mysql_exec "$database" -e "SELECT status, error FROM app_schema_migrations WHERE migration_id = '043_approval_execution_state_parity.sql'" | grep -Eq '^running[[:space:]]+qualification interrupted migration$' ;;
esac

echo "qualification $scenario passed against existing container: database=$database"
