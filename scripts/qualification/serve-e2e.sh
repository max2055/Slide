#!/usr/bin/env bash
# macOS /bin/bash is 3.2 (no `wait -n`). Services stay in this process group;
# explicit stops kill only pids tracked from this run's service tree via serve-e2e-tracker.py.
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$script_dir/../.." && pwd)"
cd "$root"

api_port="${QUALIFICATION_API_PORT:-3003}"
ws_port="${QUALIFICATION_WS_PORT:-28890}"
frontend_port="${QUALIFICATION_FRONTEND_PORT:-5175}"
database_name="${QUALIFICATION_MANAGED_DB_NAME:-db_ops_ai_qualification}"
qualification_encryption_key='qualification-e2e-key-32-bytes!!'
qualification_jwt_secret="$(node --input-type=module -e 'import { randomBytes } from "node:crypto"; process.stdout.write(randomBytes(32).toString("hex"))')"

service_pid="" api_pid="" vite_pid="" llm_pid="" group_pgid="" baseline_pids="" owned_pids=" "
cleaned_up=0 stop_requested=0 tracker_pid="" tracker_dir="" tracker_py="" tracker_sock=""

capture_baseline() {
  local pid pgid
  group_pgid="$(ps -o pgid= -p "$$" 2>/dev/null | tr -d '[:space:]' || true)"
  baseline_pids=" $$ "
  while read -r pid pgid; do
    if [[ "$pid" =~ ^[1-9][0-9]*$ && "$pgid" == "$group_pgid" ]]; then baseline_pids="${baseline_pids}${pid} "; fi
  done <<EOF
$(ps -ax -o pid=,pgid= 2>/dev/null || true)
EOF
}

known_pid() { case "$baseline_pids" in *" $1 "*) return 0 ;; esac; return 1; }

remember_owned() {
  local id="$1"
  [[ "$id" =~ ^[1-9][0-9]*$ ]] || return 0
  if [[ "$id" == "$$" || "$id" == "1" ]] || known_pid "$id"; then return 0; fi
  case "$owned_pids" in *" $id "*) return 0 ;; esac
  owned_pids="${owned_pids}${id} "
}

tracker_script() {
  if [[ -n "${tracker_py:-}" && -f "$tracker_py" ]]; then printf '%s' "$tracker_py"; else printf '%s' "$script_dir/serve-e2e-tracker.py"; fi
}

ensure_tracker() {
  local attempt=0
  if [[ -n "${tracker_pid:-}" ]] && kill -0 "$tracker_pid" 2>/dev/null; then return 0; fi
  tracker_py="$(tracker_script)"
  [[ -f "$tracker_py" ]] || { printf 'E2E服务异常：缺少进程跟踪器 %s\n' "$tracker_py" >&2; return 1; }
  tracker_dir="$(mktemp -d "${TMPDIR:-/tmp}/serve-e2e-track.XXXXXX")"
  tracker_sock="$tracker_dir/sock"
  python3 "$tracker_py" --serve "$tracker_dir" &
  tracker_pid=$!
  remember_owned "$tracker_pid"
  while [[ "$attempt" -lt 200 ]]; do
    if [[ -f "$tracker_dir/ready" && -S "$tracker_sock" ]]; then return 0; fi
    kill -0 "$tracker_pid" 2>/dev/null || { printf 'E2E服务异常：进程跟踪器退出\n' >&2; return 1; }
    attempt=$((attempt + 1)); sleep 0.05 || true
  done
  printf 'E2E服务异常：进程跟踪器未就绪\n' >&2; return 1
}

tracker_rpc() { python3 "$(tracker_script)" --rpc "$tracker_sock" "$@"; }

collect_tracked_pids() {
  local reply id
  [[ -n "${tracker_sock:-}" && -S "$tracker_sock" ]] || return 0
  reply="$(tracker_rpc collect 2>/dev/null || true)"
  for id in $reply; do remember_owned "$id"; done
}

record_service_tree() {
  local snapshot pid ppid queue=" $$" current rest seen=" "
  collect_tracked_pids
  snapshot="$(ps -ax -o pid=,ppid= 2>/dev/null || true)"
  for pid in "$api_pid" "$vite_pid" "$llm_pid"; do
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then queue="$queue $pid"; fi
  done
  queue="$queue $owned_pids"
  while [[ "$queue" =~ [0-9] ]]; do
    queue="${queue#"${queue%%[![:space:]]*}"}"
    current="${queue%%[[:space:]]*}"
    rest="${queue#"$current"}"
    queue="${rest#"${rest%%[![:space:]]*}"}"
    [[ "$current" =~ ^[1-9][0-9]*$ ]] || continue
    case "$seen" in *" $current "*) continue ;; esac
    seen="${seen}${current} "
    remember_owned "$current"
    while read -r pid ppid; do
      if [[ "$ppid" == "$current" ]]; then queue="$queue $pid"; fi
    done <<EOF
$snapshot
EOF
  done
  return 0
}

start_service() {
  check_stop
  local reply
  service_pid=""
  ensure_tracker
  reply="$(tracker_rpc spawn --cwd "$PWD" -- "$@")" || return 1
  service_pid="$(printf '%s' "$reply" | tr -d '[:space:]')"
  [[ "$service_pid" =~ ^[1-9][0-9]*$ ]] || { printf 'E2E服务异常：进程跟踪器没有返回服务 pid\n' >&2; return 1; }
  remember_owned "$service_pid"
}

child_finished() {
  local pid="$1" state status=""
  if kill -0 "$pid" 2>/dev/null; then
    state="$(ps -o state= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ -z "$state" || "${state#Z}" == "$state" ]]; then return 1; fi
  fi
  if [[ -n "${tracker_sock:-}" && -S "$tracker_sock" ]]; then
    status="$(tracker_rpc status "$pid" 2>/dev/null || true)"
    if [[ "$status" =~ ^[0-9]+$ ]]; then printf '%s' "$status"; return 0; fi
  fi
  wait "$pid" 2>/dev/null || status=$?
  printf '%s' "$status"; return 0
}

signal_owned() {
  local signal="$1" member
  for member in $owned_pids; do
    if [[ -n "${tracker_pid:-}" && "$member" == "$tracker_pid" ]]; then continue; fi
    kill "-$signal" "$member" 2>/dev/null || true
  done
}

stop_our_processes() {
  local pid
  record_service_tree; signal_owned TERM; sleep 0.2 || true
  record_service_tree; signal_owned KILL
  record_service_tree; signal_owned KILL
  if [[ "${tracker_pid:-}" =~ ^[1-9][0-9]*$ ]]; then
    kill -TERM "$tracker_pid" 2>/dev/null || true; wait "$tracker_pid" 2>/dev/null || true
  fi
  if [[ -n "${tracker_dir:-}" && -d "$tracker_dir" ]]; then rm -rf "$tracker_dir"; tracker_sock=""; fi
  for pid in "$api_pid" "$vite_pid" "$llm_pid"; do
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then wait "$pid" 2>/dev/null || true; fi
  done
  return 0
}

gap_probe() {
  local label="$1" expect="$2"; shift 2
  local probe_dir="${SERVE_E2E_DIR:?}" child_pid finished=0 child_ppid="" child_pgid="" shell_pgid="" owned=0 _
  capture_baseline; start_service "$@"; api_pid="$service_pid"
  for _ in $(seq 1 40); do
    if [[ -s "$probe_dir/child" ]] && ! kill -0 "$api_pid" 2>/dev/null; then break; fi
    sleep 0.05 || true
  done
  sleep 0.1 || true
  child_pid="$(tr -d '[:space:]' <"$probe_dir/child" 2>/dev/null || true)"
  [[ "$child_pid" =~ ^[1-9][0-9]*$ ]] || { printf 'FAIL %s child pid missing\n' "$label" >&2; exit 1; }
  child_ppid="$(ps -o ppid= -p "$child_pid" 2>/dev/null | tr -d '[:space:]' || true)"
  child_pgid="$(ps -o pgid= -p "$child_pid" 2>/dev/null | tr -d '[:space:]' || true)"
  shell_pgid="$(ps -o pgid= -p "$$" 2>/dev/null | tr -d '[:space:]' || true)"
  printf 'orphan_before_ppid=%s orphan_before_pgid=%s shell_pgid=%s\n' "${child_ppid:-none}" "${child_pgid:-none}" "${shell_pgid:-none}"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    if [[ "$child_ppid" == "1" ]]; then owned=1; fi
  elif [[ -n "${tracker_pid:-}" && "$child_ppid" == "$tracker_pid" ]]; then owned=1; fi
  [[ "$owned" == 1 && -n "$shell_pgid" && "$child_pgid" == "$shell_pgid" ]] || { printf 'FAIL %s child was not an in-group tracked orphan\n' "$label" >&2; exit 1; }
  printf 'orphan_before_owner=tracked\n'
  finished="$(child_finished "$api_pid")" || { printf 'FAIL %s service still running\n' "$label" >&2; exit 1; }
  printf 'service_exit=%s\n' "$finished"
  [[ "$finished" == "$expect" ]] || { printf 'FAIL %s exit %s != %s\n' "$label" "$finished" "$expect" >&2; exit 1; }
  record_service_tree; stop_our_processes
  if kill -0 "$child_pid" 2>/dev/null; then
    printf 'FAIL orphan service child survives: %s\n' "$child_pid" >&2
    ps -o pid=,ppid=,pgid=,command= -p "$child_pid" >&2 || true
    kill -TERM "$child_pid" 2>/dev/null || true; exit 1
  fi
  printf 'PASS %s\n' "$label"; exit 0
}

cleanup() {
  if [[ "$cleaned_up" == 1 ]]; then return 0; fi
  cleaned_up=1; trap '' INT TERM
  if [[ "$stop_requested" == 1 ]]; then printf 'E2E服务停止：收到信号，清理本次进程 pid=%s\n' "$$" >&2; fi
  stop_our_processes
  if [[ "$stop_requested" == 1 ]]; then exit 0; fi
  return 0
}
check_stop() { if [[ "$stop_requested" == 1 ]]; then exit 0; fi; }

# Keep signal trap to a builtin assignment (avoid GNU Bash nested command-substitution crash).
trap 'stop_requested=1' INT TERM
trap cleanup EXIT

if [[ "${SERVE_E2E_FUNCTION_PROBE:-}" == "fork-gap" ]]; then
  gap_probe fork-gap 7 /bin/bash -c 'sleep 60 & echo $! > "$1"; exit 7' bash "${SERVE_E2E_DIR:?}/child"
fi
if [[ "${SERVE_E2E_FUNCTION_PROBE:-}" == "node-gap" ]]; then
  [[ -x "${SERVE_E2E_NODE:-}" ]] || { printf 'FAIL node-gap missing node\n' >&2; exit 1; }
  gap_probe node-gap 3 "$SERVE_E2E_NODE" --input-type=module -e 'import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs"; const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" }); writeFileSync(process.env.SERVE_E2E_DIR + "/child", String(child.pid)); child.unref(); process.exit(3);'
fi

QUALIFICATION_DB_NAME="$database_name" pnpm --filter slide-api exec node ../../scripts/qualification/reset-e2e-db.mjs
DB_NAME="$database_name" pnpm --filter slide-api exec tsx init-db.ts
QUALIFICATION_DB_NAME="$database_name" QUALIFICATION_ADMIN_PASSWORD="${QUALIFICATION_ADMIN_PASSWORD:?QUALIFICATION_ADMIN_PASSWORD is required}" \
  ENCRYPTION_KEY="$qualification_encryption_key" pnpm --filter slide-api exec node ../../scripts/qualification/bootstrap-admin.mjs
if [[ -n "${QUALIFICATION_DEEPSEEK_API_KEY:-}" ]]; then
  DB_NAME="$database_name" ENCRYPTION_KEY="$qualification_encryption_key" pnpm --filter slide-api exec tsx ../../scripts/qualification/configure-deepseek.ts
fi

capture_baseline
if [[ "${QUALIFICATION_CANCELLATION_E2E:-0}" == "1" ]]; then
  start_service node scripts/qualification/cancellable-openai-server.mjs
  llm_pid="$service_pid"; record_service_tree
  DB_NAME="$database_name" ENCRYPTION_KEY="$qualification_encryption_key" pnpm --filter slide-api exec tsx ../../scripts/qualification/configure-cancellable-provider.ts
fi

PORT="$api_port" AGENT_WS_PORT="$ws_port" DB_NAME="$database_name" JWT_SECRET_KEY="$qualification_jwt_secret" ENCRYPTION_KEY="$qualification_encryption_key" \
  start_service bash -c 'cd apps/db-ops-api && exec node --import tsx server.ts'
api_pid="$service_pid"; record_service_tree

ready=0
for _ in $(seq 1 45); do
  finished=""; record_service_tree; check_stop
  if finished="$(child_finished "$api_pid")"; then
    check_stop; printf 'E2E服务异常：API退出 code=%s pid=%s\n' "$finished" "$api_pid" >&2; exit 1
  fi
  check_stop
  if curl --fail --silent --max-time 1 "http://127.0.0.1:${api_port}/api/health/ready" >/dev/null; then ready=1; break; fi
  sleep 1 || true
done
[[ "$ready" == 1 ]] || { printf 'E2E服务异常：API在时限内未就绪 pid=%s\n' "$api_pid" >&2; exit 1; }

VITE_API_PROXY_TARGET="http://127.0.0.1:${api_port}" VITE_AGENT_WS_PROXY_TARGET="http://127.0.0.1:${ws_port}" VITE_AGENT_WS_URL="ws://127.0.0.1:${ws_port}" \
  start_service node frontend/node_modules/vite/bin/vite.js --host 127.0.0.1 --port "$frontend_port" --strictPort frontend
vite_pid="$service_pid"; record_service_tree

while true; do
  finished=""; record_service_tree; check_stop
  if finished="$(child_finished "$api_pid")"; then check_stop; printf 'E2E服务异常：API退出 code=%s pid=%s\n' "$finished" "$api_pid" >&2; exit 1; fi
  check_stop
  if finished="$(child_finished "$vite_pid")"; then check_stop; printf 'E2E服务异常：Vite退出 code=%s pid=%s\n' "$finished" "$vite_pid" >&2; exit 1; fi
  check_stop; sleep 0.2 || true
done
