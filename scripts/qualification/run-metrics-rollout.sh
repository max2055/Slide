#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root_dir"
umask 077
output_dir="${METRICS_ROLLOUT_OUTPUT_DIR:-$root_dir/outputs}"
mkdir -p -- "$output_dir"
output_dir="$(cd -- "$output_dir" && pwd)"
report_dir="$(mktemp -d "$output_dir/metrics-rollout.XXXXXX")"
echo "Metrics rollout evidence: $report_dir"

mysql_id=''
host_id=''
metrics_exit=not-run
docs_exit=not-run
observation_exit=0
stage=startup
cleanup() {
  local command_exit=$? cleanup_exit=0 id status
  trap - EXIT
  for id in "$host_id" "$mysql_id"; do
    [[ -n "$id" ]] || continue
    docker stop --timeout 10 "$id" >/dev/null || cleanup_exit=$?
    docker rm --force --volumes "$id" >/dev/null || cleanup_exit=$?
  done
  status="metrics-rollout: stage=$stage command_exit=$command_exit metrics_exit=$metrics_exit docs_exit=$docs_exit observation_exit=$observation_exit cleanup_exit=$cleanup_exit seconds=$SECONDS"
  echo "$status"
  if ! printf '%s\n' "$status" > "$report_dir/status.txt"; then
    echo 'metrics-rollout: cannot write status evidence' >&2
    observation_exit=1
  fi
  if [[ "$command_exit" != 0 ]]; then exit "$command_exit"; fi
  if [[ "$observation_exit" != 0 ]]; then exit "$observation_exit"; fi
  exit "$cleanup_exit"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Ports are allocated by Docker; no existing DB, .env, or application process is used.
mysql_id="$(docker create --env MYSQL_ALLOW_EMPTY_PASSWORD=yes --publish 127.0.0.1::3306 mysql:8.4)"
host_id="$(docker create --publish 127.0.0.1::22 alpine:3.22 sh -c \
  'apk add --no-cache openssh procps util-linux coreutils && ssh-keygen -A && adduser -D fixture && echo fixture:isolated-fixture | chpasswd && exec /usr/sbin/sshd -D -e')"
docker start "$mysql_id" "$host_id" >/dev/null

fixture_port() {
  local mapping
  mapping="$(docker port "$@")" || return "$?"
  if [[ "$mapping" =~ ^127[.]0[.]0[.]1:([1-9][0-9]*)$ ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
  else
    echo "Missing loopback port for $2" >&2
    return 1
  fi
}
mysql_port="$(fixture_port "$mysql_id" 3306/tcp)"
ssh_port="$(fixture_port "$host_id" 22/tcp)"
ready=0
for ((attempt=1; attempt<=60; attempt++)); do
  if docker exec "$mysql_id" mysqladmin --host=127.0.0.1 --connect-timeout=1 ping --silent >/dev/null 2>&1 \
    && docker exec "$host_id" pgrep -x sshd >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then
  echo 'Isolated container readiness failed' >&2
  docker logs "$mysql_id" >&2 || true
  docker logs "$host_id" >&2 || true
  exit 1
fi

# The metrics subtree also contains independent gates that read private resources
# when opted in. Pass only this run's fixture settings and runtime paths.
test_env=(env -i "PATH=$PATH" "HOME=$HOME" "TMPDIR=${TMPDIR:-/tmp}" DOTENV_CONFIG_PATH=/dev/null
  DB_HOST=127.0.0.1 "DB_PORT=$mysql_port" DB_USER=root DB_PASSWORD= DB_NAME=slide_metrics_rollout
  "METRICS_TEST_MYSQL_PORT=$mysql_port" METRICS_TEST_MYSQL_PASSWORD=
  "METRICS_TEST_SSH_PORT=$ssh_port" METRICS_TEST_SSH_PASSWORD=isolated-fixture METRICS_BROWSER=1
  "METRIC_TEST_ARTIFACT_DIR=$report_dir"
  "MAX76_DATABASE_REPORT=$report_dir/database-evidence.json"
  "MAX76_HOST_REPORT=$report_dir/host-evidence.json"
  "MAX76_SNMP_REPORT=$report_dir/snmp-evidence.json"
  "MAX76_CAPACITY_REPORT=$report_dir/capacity.json")
for name in CI COREPACK_HOME PNPM_HOME PLAYWRIGHT_BROWSERS_PATH XDG_CACHE_HOME; do
  if [[ -n "${!name:-}" ]]; then test_env+=("$name=${!name}"); fi
done

run_gate() {
  local gate="$1"
  shift
  "${test_env[@]}" pnpm --filter slide-api exec vitest run "$@" \
    --reporter=default --reporter=json --outputFile="$report_dir/$gate.json"
}
require_evidence() {
  local report
  for report in "$@"; do
    if [[ ! -s "$report_dir/$report" ]]; then
      echo "Missing metrics rollout evidence: $report" >&2
      observation_exit=1
    fi
  done
}

stage=metrics
metrics_exit=running
if run_gate metrics src/metrics src/contracts/metrics --maxWorkers=1; then
  metrics_exit=0
else
  metrics_exit=$?
fi
require_evidence metrics.json
if [[ "$metrics_exit" != 0 ]]; then exit "$metrics_exit"; fi
require_evidence database-evidence.json host-evidence.json snmp-evidence.json capacity.json
for viewport in 1440x900 1366x768 1920x1080; do
  for state in normal retained forbidden; do
    require_evidence "slide-metric-consumers-evidence/$viewport-$state.png"
  done
done

stage=docs
docs_exit=running
if run_gate docs tests/phase-94-docs-structure.test.ts; then
  docs_exit=0
else
  docs_exit=$?
fi
require_evidence docs.json
exit "$docs_exit"
