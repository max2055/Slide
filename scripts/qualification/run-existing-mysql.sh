#!/usr/bin/env bash
password="${QUALIFICATION_MYSQL_PASSWORD:?QUALIFICATION_MYSQL_PASSWORD must be explicitly injected}"
set -euo pipefail

scenario="${1:-}"
if [[ "$scenario" != "bootstrap-upgrade" && "$scenario" != "failover" && "$scenario" != "backup-restore" && "$scenario" != "stability" && "$scenario" != "startup-negative" && "$scenario" != "alert-rca" && "$scenario" != "agent-run-failure" && "$scenario" != "agent-run-cancel" && "$scenario" != "collection-schedule" && "$scenario" != "server-collector-failures" && "$scenario" != "health-truth" && "$scenario" != "workflow-catalog" && "$scenario" != "adapter-uat" && "$scenario" != "oracle-adapter-uat" && "$scenario" != "email-delivery" ]]; then
  echo "usage: $0 {bootstrap-upgrade|failover|backup-restore|stability|startup-negative|alert-rca|agent-run-failure|agent-run-cancel|collection-schedule|server-collector-failures|health-truth|workflow-catalog|adapter-uat|oracle-adapter-uat|email-delivery}" >&2
  exit 64
fi

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

container="${QUALIFICATION_MYSQL_CONTAINER:-mysql}"
host="${QUALIFICATION_MYSQL_HOST:-127.0.0.1}"
port="${QUALIFICATION_MYSQL_PORT:-3306}"
user="${QUALIFICATION_MYSQL_USER:-root}"
run_id="$(date +%Y%m%d%H%M%S)-$RANDOM"
database="slide_qualification_existing_${run_id//-/}"
restore_database="${database}_restore"
backup=""
server_pid=""

mysql_exec() {
  docker exec -e "MYSQL_PWD=$password" "$container" mysql -u"$user" "$@"
}

drop_database() {
  local name="$1"
  if [[ "$name" != slide_qualification_existing_* ]]; then
    echo "refusing to drop non-qualification database: $name" >&2
    return 1
  fi
  mysql_exec -e "DROP DATABASE IF EXISTS \`$name\`"
}

cleanup() {
  if [[ -n "$server_pid" ]] && kill -0 "$server_pid" 2>/dev/null; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  [[ -n "$backup" ]] && rm -f "$backup"
  drop_database "$restore_database" >/dev/null 2>&1 || true
  drop_database "$database" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

if ! docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null | grep -qx true; then
  echo "existing MySQL container is not running: $container" >&2
  exit 1
fi
mysql_exec -e 'SELECT 1' >/dev/null
mysql_exec -e "CREATE DATABASE \`$database\` DEFAULT CHARACTER SET utf8mb4"

run_init() {
  DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" \
    pnpm --filter slide-api exec tsx init-db.ts
}

run_assertion() {
  local assertion="$1"
  local target_database="$2"
  shift 2
  DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$target_database" \
    pnpm --filter slide-api exec tsx "$assertion" "$@"
}

assert_process_rejects_startup() {
  local label="$1"
  local expected_pattern="$2"
  local forbidden_pattern="$3"
  shift 3
  local log
  # BSD mktemp requires the X sequence at the end of its template.
  log="$(mktemp "${TMPDIR:-/tmp}/slide-qualification-${label}.XXXXXX")"
  set +e
  "$@" >"$log" 2>&1
  local status=$?
  set -e
  if [[ "$status" -eq 0 ]]; then
    cat "$log" >&2
    rm -f "$log"
    echo "qualification $label unexpectedly started successfully" >&2
    return 1
  fi
  if grep -Eq "Schema migration ledger is current|Agent Engine 已启动|Server listening" "$log"; then
    cat "$log" >&2
    rm -f "$log"
    echo "qualification $label reached listener or worker initialization" >&2
    return 1
  fi
  if [[ -n "$forbidden_pattern" ]] && grep -Eq "$forbidden_pattern" "$log"; then
    cat "$log" >&2
    rm -f "$log"
    echo "qualification $label failed for an unexpected earlier reason (matched: $forbidden_pattern)" >&2
    return 1
  fi
  if [[ -n "$expected_pattern" ]] && ! grep -Eq "$expected_pattern" "$log"; then
    cat "$log" >&2
    rm -f "$log"
    echo "qualification $label did not report expected rejection pattern: $expected_pattern" >&2
    return 1
  fi
  rm -f "$log"
}

run_init
if [[ "$scenario" == "bootstrap-upgrade" ]]; then
  run_init
fi
run_assertion ../../tests/qualification/assert-bootstrap.ts "$database"

if [[ "$scenario" == "failover" ]]; then
  run_assertion ../../tests/qualification/assert-failover.ts "$database"
fi

if [[ "$scenario" == "backup-restore" ]]; then
  backup="$(mktemp "${TMPDIR:-/tmp}/slide-qualification-backup.XXXXXX")"
  run_assertion ../../tests/qualification/assert-backup-restore.ts "$database" seed
  docker exec -e "MYSQL_PWD=$password" "$container" mysqldump --single-transaction --set-gtid-purged=OFF -u"$user" "$database" > "$backup"
  mysql_exec -e "CREATE DATABASE \`$restore_database\` DEFAULT CHARACTER SET utf8mb4"
  docker exec -i -e "MYSQL_PWD=$password" "$container" mysql -u"$user" "$restore_database" < "$backup"
  run_assertion ../../tests/qualification/assert-backup-restore.ts "$restore_database" verify
fi

if [[ "$scenario" == "stability" ]]; then
  run_assertion ../../tests/qualification/assert-stability.ts "$database"
fi

if [[ "$scenario" == "alert-rca" ]]; then
  run_assertion ../../tests/qualification/assert-alert-rca.ts "$database"
fi

if [[ "$scenario" == "agent-run-failure" ]]; then
  run_assertion ../../tests/qualification/assert-agent-run-failure.ts "$database"
fi

if [[ "$scenario" == "agent-run-cancel" ]]; then
  run_assertion ../../tests/qualification/assert-agent-run-cancel.ts "$database"
fi

if [[ "$scenario" == "collection-schedule" ]]; then
  run_assertion ../../tests/qualification/assert-collection-schedule.ts "$database"
fi

if [[ "$scenario" == "server-collector-failures" ]]; then
  run_assertion ../../tests/qualification/assert-server-collector-failures.ts "$database"
fi

if [[ "$scenario" == "health-truth" ]]; then
  run_assertion ../../tests/qualification/assert-health-truth.ts "$database"
fi

if [[ "$scenario" == "workflow-catalog" ]]; then
  # Exercise every registered handler through the real process-level worker.
  # The isolated database has no resources, reports, or enabled channels: these
  # jobs take their safe no-op/skip paths and cannot make external calls. Ports
  # are deliberately outside 3000/5173.
  declare -a active_workflow_job_ids=()
  declare -a retired_notification_job_ids=()
  enqueue_workflow_job() {
    local job_type="$1"
    local payload="$2"
    local bucket="${3:-active}"
    local job_id
    job_id="$(uuidgen | tr '[:upper:]' '[:lower:]')"
    # Application pools run in UTC, while the operator-provided MySQL CLI
    # session may use the host time zone. The durable worker compares against
    # its own UTC NOW(), so qualification jobs must be due in that same zone.
    mysql_exec "$database" -e "INSERT INTO workflow_jobs (id, job_type, schema_version, payload, idempotency_key, max_attempts, available_at) VALUES ('$job_id', '$job_type', 1, '$payload', 'qualification-$job_type-$run_id', 1, UTC_TIMESTAMP())"
    if [[ "$bucket" == "retired" ]]; then
      retired_notification_job_ids+=("$job_id")
    else
      active_workflow_job_ids+=("$job_id")
    fi
  }
  enqueue_workflow_job capacity.collect '{}' active
  enqueue_workflow_job baseline.cleanup '{}' active
  enqueue_workflow_job alert.evaluate '{}' active
  enqueue_workflow_job report.schedule '{}' active
  # Slide alert notification dispatch/delivery workers are retired after HertzBeat
  # cutover and must remain unclaimed (queued, attempts=0) while report.notify
  # stays active and persists its safe unavailable-source skip outcome.
  enqueue_workflow_job notification.dispatch '{}' retired
  enqueue_workflow_job notification.deliver '{\"alertId\":0,\"channelId\":0}' retired
  enqueue_workflow_job report.notify '{\"reportId\":1,\"channelId\":1}' active
  active_job_ids_sql="$(printf "'%s'," "${active_workflow_job_ids[@]}")"
  active_job_ids_sql="${active_job_ids_sql%,}"
  retired_job_ids_sql="$(printf "'%s'," "${retired_notification_job_ids[@]}")"
  retired_job_ids_sql="${retired_job_ids_sql%,}"
  log="$(mktemp "${TMPDIR:-/tmp}/slide-qualification-workflow.XXXXXX")"
  env NODE_ENV=development PORT=3004 AGENT_WS_PORT=28891 DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" \
    JWT_SECRET_KEY=qualification-jwt-secret-2026-07-19-long ENCRYPTION_KEY=qualification-encryption-secret-2026-07-19 INITIAL_ADMIN_USERNAME=qualification INITIAL_ADMIN_PASSWORD=qualification \
    pnpm --filter slide-api exec tsx server.ts >"$log" 2>&1 &
  server_pid=$!
  completed=0
  for _ in {1..30}; do
    completed="$(mysql_exec "$database" -N -e "SELECT COUNT(*) FROM workflow_jobs WHERE id IN ($active_job_ids_sql) AND state = 'completed'")"
    [[ "$completed" -eq "${#active_workflow_job_ids[@]}" ]] && break
    sleep 1
  done
  if [[ "$completed" -ne "${#active_workflow_job_ids[@]}" ]]; then
    cat "$log" >&2
    rm -f "$log"
    echo "workflow catalog qualification did not complete all controlled jobs (completed=$completed expected=${#active_workflow_job_ids[@]})" >&2
    exit 1
  fi
  retired_unclaimed="$(mysql_exec "$database" -N -e "SELECT COUNT(*) FROM workflow_jobs WHERE id IN ($retired_job_ids_sql) AND state = 'queued' AND attempts = 0")"
  if [[ "$retired_unclaimed" -ne "${#retired_notification_job_ids[@]}" ]]; then
    cat "$log" >&2
    rm -f "$log"
    echo "workflow catalog qualification unexpectedly claimed retired alert notification jobs (unclaimed=$retired_unclaimed expected=${#retired_notification_job_ids[@]})" >&2
    exit 1
  fi
  report_notify_skips="$(mysql_exec "$database" -N -e "SELECT COUNT(*) FROM notification_delivery_states d JOIN workflow_jobs j ON BINARY j.id = BINARY d.workflow_job_id WHERE j.idempotency_key = 'qualification-report.notify-$run_id' AND d.kind = 'report' AND d.state = 'skipped' AND d.error_code = 'DELIVERY_SOURCE_UNAVAILABLE'")"
  if [[ "$report_notify_skips" -ne 1 ]]; then
    cat "$log" >&2
    rm -f "$log"
    echo "workflow catalog qualification did not persist the unavailable report notification skip (count=$report_notify_skips)" >&2
    exit 1
  fi
  kill "$server_pid"
  wait "$server_pid" || true
  server_pid=""
  rm -f "$log"
fi

if [[ "$scenario" == "adapter-uat" ]]; then
  run_assertion ../../tests/qualification/assert-adapter-uat.ts "$database"
fi

if [[ "$scenario" == "oracle-adapter-uat" ]]; then
  run_assertion ../../tests/qualification/assert-oracle-adapter-uat.ts "$database"
fi

if [[ "$scenario" == "email-delivery" ]]; then
  if [[ -z "${QUALIFICATION_SMTP_TO:-}" || -z "${QUALIFICATION_SMTP_PASSWORD:-}" ]]; then
    echo "email-delivery requires QUALIFICATION_SMTP_TO and QUALIFICATION_SMTP_PASSWORD" >&2
    exit 64
  fi
  ENCRYPTION_KEY=qualification-encryption-secret-2026-07-19-not-production \
    run_assertion ../../tests/qualification/assert-email-delivery.ts "$database"
fi

if [[ "$scenario" == "startup-negative" ]]; then
  # Generate valid production-grade ephemeral credentials (32-byte hex ENCRYPTION_KEY,
  # >=32-char JWT_SECRET_KEY, >=12-char INITIAL_ADMIN_PASSWORD) so downstream startup
  # checks are never masked by SecurityConfigurationError.
  jwt="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
  enc="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
  pw="$(node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')"

  # A production process must reject weak/missing secrets before it connects to
  # MySQL or can bind a listener.
  assert_process_rejects_startup weak-production-secret \
    "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError" \
    "HERTZBEAT_MONITORING_SOURCE_REQUIRED|LEGACY_SLIDE_MONITORING_REMOVED|数据库连接成功" \
    env NODE_ENV=production PORT=3004 AGENT_WS_PORT=28891 DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" \
    JWT_SECRET_KEY=secret ENCRYPTION_KEY="$enc" INITIAL_ADMIN_USERNAME=qualification INITIAL_ADMIN_PASSWORD="$pw" \
    pnpm --filter slide-api exec tsx server.ts

  # Production startup without HertzBeat or with removed legacy monitoring flags
  # must fail closed specifically at startupConfig(), not security-config validation.
  assert_process_rejects_startup missing-hertzbeat-production \
    "HERTZBEAT_MONITORING_SOURCE_REQUIRED" \
    "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError" \
    env NODE_ENV=production PORT=3004 AGENT_WS_PORT=28891 DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" \
    JWT_SECRET_KEY="$jwt" ENCRYPTION_KEY="$enc" INITIAL_ADMIN_USERNAME=qualification INITIAL_ADMIN_PASSWORD="$pw" \
    pnpm --filter slide-api exec tsx server.ts

  assert_process_rejects_startup legacy-monitoring-cutover-flag \
    "LEGACY_SLIDE_MONITORING_REMOVED" \
    "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError" \
    env NODE_ENV=production SLIDE_HERTZBEAT_MONITORING_CUTOVER=false PORT=3004 AGENT_WS_PORT=28891 DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" \
    JWT_SECRET_KEY="$jwt" ENCRYPTION_KEY="$enc" INITIAL_ADMIN_USERNAME=qualification INITIAL_ADMIN_PASSWORD="$pw" \
    pnpm --filter slide-api exec tsx server.ts

  assert_process_rejects_startup legacy-metrics-collection-flag \
    "LEGACY_SLIDE_MONITORING_REMOVED" \
    "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError" \
    env NODE_ENV=production METRICS_COLLECTION_ENABLED=true PORT=3004 AGENT_WS_PORT=28891 DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" \
    JWT_SECRET_KEY="$jwt" ENCRYPTION_KEY="$enc" INITIAL_ADMIN_USERNAME=qualification INITIAL_ADMIN_PASSWORD="$pw" \
    pnpm --filter slide-api exec tsx server.ts

  # Simulate an interrupted migration after a successful initialization. The
  # server must pass security & startupConfig checks, connect to MySQL, and
  # fail closed on the interrupted migration ledger row.
  mysql_exec "$database" -e "UPDATE app_schema_migrations SET status = 'running', error = 'qualification interrupted migration' WHERE migration_id = '043_approval_execution_state_parity.sql'"
  assert_process_rejects_startup interrupted-migration \
    "043_approval_execution_state_parity\.sql|interrupted|running" \
    "FATAL_UNCAUGHT_EXCEPTION|SecurityConfigurationError|HERTZBEAT_MONITORING_SOURCE_REQUIRED|LEGACY_SLIDE_MONITORING_REMOVED" \
    env NODE_ENV=production SLIDE_ALLOW_MONITORING_UNCONFIGURED=true PORT=3004 AGENT_WS_PORT=28891 DB_HOST="$host" DB_PORT="$port" DB_USER="$user" DB_PASSWORD="$password" DB_NAME="$database" \
    JWT_SECRET_KEY="$jwt" ENCRYPTION_KEY="$enc" INITIAL_ADMIN_USERNAME=qualification INITIAL_ADMIN_PASSWORD="$pw" \
    pnpm --filter slide-api exec tsx server.ts
  mysql_exec "$database" -e "SELECT status, error FROM app_schema_migrations WHERE migration_id = '043_approval_execution_state_parity.sql'" | grep -Eq '^running[[:space:]]+qualification interrupted migration$'
fi

echo "qualification $scenario passed against existing container: database=$database"
