#!/usr/bin/env bash
# Isolated supervisor check for scripts/qualification/serve-e2e.sh (#460).
set -u

root="$(cd "$(dirname "$0")/../.." && pwd)"
real_node="${1:-$(command -v node)}"
real_python="$(command -v python3)"
export SERVE_E2E_PYTHON="$real_python"
script="$root/scripts/qualification/serve-e2e.sh"
work="$(mktemp -d "${TMPDIR:-/tmp}/max288-XXXXXX")"
bin="$work/bin"
mkdir -p "$bin"
result=0 bystander="" watchdog=""

finish() {
  local pid
  for pid in "${watchdog:-}" "${bystander:-}"; do
    [[ -n "$pid" ]] && { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }
  done
  if [[ -f "$work/pids" ]]; then
    while read -r pid; do [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -TERM "$pid" 2>/dev/null || true; done <"$work/pids"
  fi
  if [[ -f "$work/orphan.pid" ]]; then
    pid="$(tr -d '[:space:]' <"$work/orphan.pid" 2>/dev/null || true)"
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -TERM "$pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap finish EXIT

printf '#!/bin/sh\nexit 0\n' >"$bin/pnpm"
cat >"$bin/curl" <<'EOF'
#!/bin/sh
ready="${SERVE_E2E_READY_FILE:-}"
[ -n "$ready" ] && [ -f "$ready" ] && exit 0
exit 1
EOF
cat >"$bin/node" <<'EOF'
#!/bin/sh
args="$*"
case "$args" in *--input-type=module*) printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'; exit 0 ;; esac
role=""
case "$args" in
  *server.ts*) role=api ;;
  *vite/bin/vite.js*) role=vite ;;
  *) echo "unexpected node invocation: $args" >&2; exit 99 ;;
esac
printf '%s\n' "$$" > "${SERVE_E2E_DIR}/${role}.pid"
sleep 600 &
printf '%s\n' "$!" > "${SERVE_E2E_DIR}/${role}.child"
mode="$(eval "printf '%s' \"\${SERVE_E2E_${role}_MODE:-stay}\"")"
[ "$role" = api ] && : > "${SERVE_E2E_READY_FILE}"
if [ "$mode" = exit ]; then
  if [ "$role" = api ]; then
    i=0
    while [ ! -s "${SERVE_E2E_DIR}/vite.pid" ]; do i=$((i + 1)); [ "$i" -gt 50 ] && exit 7; sleep 0.1; done
    sleep 0.3; exit 7
  fi
  sleep 0.4; exit 9
fi
exec sleep 600
EOF
cat >"$bin/python3" <<'EOF'
#!/bin/sh
if [ "${SERVE_E2E_COLLECT_GATE:-}" = 1 ] && [ "${2:-}" = --rpc ] && [ "${4:-}" = collect ] &&
   [ -s "${SERVE_E2E_DIR}/vite.pid" ] && [ ! -f "${SERVE_E2E_DIR}/collect-used" ]; then
  : > "${SERVE_E2E_DIR}/collect-used"; : > "${SERVE_E2E_DIR}/collect-entered"
  count=0
  while [ ! -f "${SERVE_E2E_DIR}/collect-release" ]; do count=$((count + 1)); [ "$count" -gt 200 ] && exit 98; sleep 0.02; done
fi
exec "$SERVE_E2E_PYTHON" "$@"
EOF
chmod +x "$bin/pnpm" "$bin/curl" "$bin/node" "$bin/python3"

sleep 600 &
bystander=$!
shell_pgid="$(ps -o pgid= -p "$$" | tr -d '[:space:]')"
bystander_pgid="$(ps -o pgid= -p "$bystander" | tr -d '[:space:]')"
alive() { kill -0 "$1" 2>/dev/null; }
fail_case() { echo "FAIL $1 $2" | tee -a "$3"; ok=0; }

create_unrelated_orphan() {
  local dest="$1" script_pid="$2" pid="" ppid="" pgid="" script_pgid=""
  pid="$(bash -c 'sleep 60 </dev/null >/dev/null 2>&1 & echo $!; exit 0' | tr -d '[:space:]')" || true
  if [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s\n' "$pid" >"$work/orphan.pid"
    ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)"
    pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)"
  fi
  script_pgid="$(ps -o pgid= -p "$script_pid" 2>/dev/null | tr -d '[:space:]' || true)"
  printf 'orphan_pid=%s\norphan_ppid=%s\norphan_pgid=%s\norphan_script_pgid=%s\n' "${pid:-none}" "${ppid:-none}" "${pgid:-none}" "${script_pgid:-none}" >"$dest"
  [[ "$pid" =~ ^[1-9][0-9]*$ && "$ppid" == "1" && -n "$script_pgid" && "$pgid" == "$script_pgid" ]]
}

run_scenario() {
  local name="$1" api_mode="$2" vite_mode="$3" signal="$4" expect_exit="$5" expect_text="$6" inject="${7:-}"
  local dir="$work/$name" err="$work/$name/stderr" report="$work/$name/report"
  mkdir -p "$dir"; : >"$work/pids"
  local script_pid="" api_pid="" vite_pid="" api_child="" vite_child="" code=0 started_at=$SECONDS diagnostic_path="$dir/lifecycle"
  case "$inject" in
    diagnostics-missing) diagnostic_path="$dir/missing/lifecycle" ;;
    diagnostics-unwritable) diagnostic_path="/dev/null/lifecycle" ;;
    diagnostics-directory) mkdir -p "$diagnostic_path" ;;
    diagnostics-invalidated) : > "$diagnostic_path" ;;
  esac
  PATH="$bin:$PATH" SERVE_E2E_DIR="$dir" SERVE_E2E_DIAGNOSTICS_FILE="$diagnostic_path" SERVE_E2E_READY_FILE="$dir/ready" \
    SERVE_E2E_PYTHON="$real_python" SERVE_E2E_COLLECT_GATE="$([[ "$inject" == collect ]] && echo 1 || echo 0)" \
    SERVE_E2E_api_MODE="$api_mode" SERVE_E2E_vite_MODE="$vite_mode" QUALIFICATION_ADMIN_PASSWORD="isolated-not-a-secret" \
    QUALIFICATION_API_PORT=39731 QUALIFICATION_WS_PORT=39732 QUALIFICATION_FRONTEND_PORT=39733 \
    QUALIFICATION_DEEPSEEK_API_KEY="" QUALIFICATION_CANCELLATION_E2E=0 \
    "$real_python" -c 'import os,signal,sys; signal.signal(signal.SIGINT,signal.SIG_DFL); os.execvp("bash",["bash",*sys.argv[1:]])' \
    "$script" >"$dir/stdout" 2>"$err" &
  script_pid=$!
  echo "START $name script_pid=$script_pid signal=$signal"
  echo "$script_pid" >>"$work/pids"
  (sleep 12; echo "elapsed=$((SECONDS - started_at))" > "$dir/watchdog-fired"; ps -ax -o pid=,ppid=,pgid=,stat=,comm= > "$dir/watchdog-processes"; kill -TERM "$script_pid" 2>/dev/null || true) >/dev/null 2>&1 &
  local local_watchdog=$! i snapshot="" api_parent=""
  echo "$local_watchdog" >>"$work/pids"

  for i in $(seq 1 30); do
    if [[ -z "$snapshot" && -s "$dir/api.pid" && -s "$dir/vite.pid" && -s "$dir/api.child" && -s "$dir/vite.child" ]]; then
      api_pid="$(cat "$dir/api.pid")"; vite_pid="$(cat "$dir/vite.pid")"; api_child="$(cat "$dir/api.child")"; vite_child="$(cat "$dir/vite.child")"
      api_parent="$(ps -o ppid= -p "$api_pid" 2>/dev/null | tr -d '[:space:]' || true)"
      snapshot="$(ps -o pid=,ppid=,pgid=,command= -p "$script_pid" -p "$api_pid" -p "$vite_pid" -p "$api_child" -p "$vite_child" -p "$bystander" ${api_parent:+-p "$api_parent"} 2>/dev/null || true)"
      [[ "$inject" == orphan ]] && { create_unrelated_orphan "$dir/orphan.txt" "$script_pid" || true; }
    fi
    if [[ "$signal" == none ]]; then alive "$script_pid" || break
    elif [[ -n "$snapshot" ]]; then
      if [[ "$inject" == collect && ! -f "$dir/collect-entered" ]]; then sleep 0.2 || true; continue; fi
      sleep 0.3 || true
      echo "SIGNAL $name target=$script_pid signal=$signal elapsed=$((SECONDS - started_at))" > "$dir/signal-sent"
      if [[ "$inject" == diagnostics-invalidated ]]; then
        rm -f "$diagnostic_path"
        mkdir "$diagnostic_path" || { echo "FAIL $name could not invalidate diagnostic destination"; result=1; }
      fi
      if kill "-$signal" "$script_pid" 2>/dev/null; then echo "signal_delivery=success" >> "$dir/signal-sent"; else echo "signal_delivery=failed" >> "$dir/signal-sent"; fi
      [[ "$inject" == collect ]] && : > "$dir/collect-release"
      break
    fi
    alive "$script_pid" || break
    sleep 0.2 || true
  done

  wait "$script_pid" || code=$?
  kill "$local_watchdog" 2>/dev/null || true; wait "$local_watchdog" 2>/dev/null || true
  api_pid="$(cat "$dir/api.pid" 2>/dev/null || true)"; vite_pid="$(cat "$dir/vite.pid" 2>/dev/null || true)"
  api_child="$(cat "$dir/api.child" 2>/dev/null || true)"; vite_child="$(cat "$dir/vite.child" 2>/dev/null || true)"
  local script_pgid api_pgid vite_pgid
  script_pgid="$(ps -o pgid= -p "$script_pid" 2>/dev/null | tr -d '[:space:]' || true)"
  api_pgid="$(ps -o pgid= -p "$api_pid" 2>/dev/null | tr -d '[:space:]' || true)"
  vite_pgid="$(ps -o pgid= -p "$vite_pid" 2>/dev/null | tr -d '[:space:]' || true)"
  {
    echo "scenario=$name elapsed=$((SECONDS - started_at))"
    cat "$dir/signal-sent" 2>/dev/null || true
    echo "script_pid=$script_pid script_pgid=${script_pgid:-gone} shell_pgid=$shell_pgid"
    echo "api_pid=${api_pid:-none} api_pgid=${api_pgid:-gone} api_child=${api_child:-none}"
    echo "vite_pid=${vite_pid:-none} vite_pgid=${vite_pgid:-gone} vite_child=${vite_child:-none}"
    echo "bystander_pid=$bystander bystander_pgid=$bystander_pgid"
    echo "script_exit=$code expected=$expect_exit signal=$signal inject=${inject:-none}"
    if [[ "$inject" == orphan ]]; then echo "unrelated_orphan<<"; cat "$dir/orphan.txt" 2>/dev/null || echo missing; echo ">>"; fi
    echo "ownership<<"; printf '%s\n' "${snapshot:-missing}"; echo ">>"
    echo "stderr<<EOF"; cat "$err" 2>/dev/null || true; echo "EOF"
  } | tee "$report"

  local ok=1
  if [[ -f "$dir/watchdog-fired" ]]; then
    cat "$dir/watchdog-fired" "$dir/watchdog-processes" 2>/dev/null | tee -a "$report"
    fail_case "$name" "reached the watchdog instead of the expected exit" "$report"
  fi
  [[ "$inject" == collect && ! -f "$dir/collect-entered" ]] && fail_case "$name" "signal missed the collect boundary" "$report"
  [[ "$code" != "$expect_exit" ]] && fail_case "$name" "exit $code != $expect_exit" "$report"
  grep -F "$expect_text" "$err" >/dev/null || fail_case "$name" "missing text: $expect_text" "$report"
  [[ -n "$api_pid" ]] && alive "$api_pid" && fail_case "$name" "api still alive $api_pid" "$report"
  [[ -n "$api_child" ]] && alive "$api_child" && fail_case "$name" "api child still alive $api_child" "$report"
  if [[ "$signal" != none || "$vite_mode" == exit || -s "$dir/vite.pid" ]]; then
    if [[ -z "$vite_pid" ]]; then fail_case "$name" "vite pid missing" "$report"
    elif alive "$vite_pid"; then fail_case "$name" "vite still alive $vite_pid" "$report"; fi
    [[ -n "$vite_child" ]] && alive "$vite_child" && fail_case "$name" "vite child still alive $vite_child" "$report"
  fi
  alive "$bystander" || fail_case "$name" "bystander killed $bystander" "$report"
  if [[ "$inject" == orphan ]]; then
    local orphan_pid orphan_ppid orphan_pgid orphan_script_pgid
    orphan_pid="$(sed -n 's/^orphan_pid=//p' "$dir/orphan.txt" 2>/dev/null || true)"
    orphan_ppid="$(sed -n 's/^orphan_ppid=//p' "$dir/orphan.txt" 2>/dev/null || true)"
    orphan_pgid="$(sed -n 's/^orphan_pgid=//p' "$dir/orphan.txt" 2>/dev/null || true)"
    orphan_script_pgid="$(sed -n 's/^orphan_script_pgid=//p' "$dir/orphan.txt" 2>/dev/null || true)"
    if [[ "$orphan_ppid" != "1" || -z "$orphan_script_pgid" || "$orphan_pgid" != "$orphan_script_pgid" ]]; then
      fail_case "$name" "orphan is not a same-group init child ppid=${orphan_ppid:-none} pgid=${orphan_pgid:-none} script_pgid=${orphan_script_pgid:-none}" "$report"
    elif [[ -z "$orphan_pid" ]] || ! alive "$orphan_pid"; then fail_case "$name" "unrelated orphan killed ${orphan_pid:-none}" "$report"
    else echo "unrelated_orphan_before=[$orphan_pid] unrelated_orphan_after=alive" | tee -a "$report"; fi
  fi
  if [[ -z "$snapshot" ]]; then fail_case "$name" "missing live ownership snapshot" "$report"
  else
    local s_pgid a_pgid a_ppid v_pgid c_pgid b_pgid t_ppid t_pgid
    s_pgid="$(awk -v id="$script_pid" '$1==id {print $3}' <<<"$snapshot")"
    a_pgid="$(awk -v id="$api_pid" '$1==id {print $3}' <<<"$snapshot")"
    a_ppid="$(awk -v id="$api_pid" '$1==id {print $2}' <<<"$snapshot")"
    v_pgid="$(awk -v id="$vite_pid" '$1==id {print $3}' <<<"$snapshot")"
    c_pgid="$(awk -v id="$api_child" '$1==id {print $3}' <<<"$snapshot")"
    b_pgid="$(awk -v id="$bystander" '$1==id {print $3}' <<<"$snapshot")"
    if [[ -z "$s_pgid" || "$a_pgid" != "$s_pgid" || "$a_pgid" == "$api_pid" ]]; then
      fail_case "$name" "api left the supervisor group ppid=$a_ppid pgid=$a_pgid script_pgid=$s_pgid" "$report"
    elif [[ "$a_ppid" != "$script_pid" ]]; then
      t_ppid="$(awk -v id="$a_ppid" '$1==id {print $2}' <<<"$snapshot")"
      t_pgid="$(awk -v id="$a_ppid" '$1==id {print $3}' <<<"$snapshot")"
      [[ "$t_ppid" != "$script_pid" || "$t_pgid" != "$s_pgid" ]] && fail_case "$name" "api parent is outside the supervisor group ppid=$a_ppid parent_ppid=${t_ppid:-none} parent_pgid=${t_pgid:-none}" "$report"
    fi
    [[ -z "$v_pgid" || "$v_pgid" != "$s_pgid" || "$v_pgid" == "$vite_pid" ]] && fail_case "$name" "vite left the supervisor group pgid=$v_pgid script_pgid=$s_pgid" "$report"
    [[ "$c_pgid" != "$s_pgid" ]] && fail_case "$name" "api child left the supervisor group pgid=$c_pgid script_pgid=$s_pgid" "$report"
    [[ "$b_pgid" != "$shell_pgid" ]] && fail_case "$name" "bystander pgid drifted $b_pgid" "$report"
  fi
  if [[ "$ok" == 1 ]]; then echo "PASS $name" | tee -a "$report"; else result=1; fi
  echo "$api_pid" "$api_child" "$vite_pid" "$vite_child" >>"$work/pids"
}

run_gap_check() {
  local name="$1" probe="$2" expect="$3" cwd="${4:-}" target="$script" dir="$work/$1" report="$work/$1/report" code=0
  mkdir -p "$dir"
  if [[ -n "$cwd" ]]; then
    (cd "$cwd" || exit 97; PATH="$bin:$PATH" SERVE_E2E_FUNCTION_PROBE="$probe" SERVE_E2E_NODE="$real_node" SERVE_E2E_DIR="$dir" \
      QUALIFICATION_ADMIN_PASSWORD="isolated-not-a-secret" QUALIFICATION_DEEPSEEK_API_KEY="" QUALIFICATION_CANCELLATION_E2E=0 \
      bash ../scripts/qualification/serve-e2e.sh >"$dir/stdout" 2>"$dir/stderr") || code=$?
  else
    PATH="$bin:$PATH" SERVE_E2E_FUNCTION_PROBE="$probe" SERVE_E2E_NODE="$real_node" SERVE_E2E_DIR="$dir" \
      QUALIFICATION_ADMIN_PASSWORD="isolated-not-a-secret" QUALIFICATION_DEEPSEEK_API_KEY="" QUALIFICATION_CANCELLATION_E2E=0 \
      bash "$target" >"$dir/stdout" 2>"$dir/stderr" || code=$?
  fi
  { echo "scenario=$name"; echo "script_exit=$code"; echo "stdout<<EOF"; cat "$dir/stdout" 2>/dev/null || true; echo "EOF"; echo "stderr<<EOF"; cat "$dir/stderr" 2>/dev/null || true; echo "EOF"; } | tee "$report"
  local ok=1
  [[ "$code" != 0 ]] && fail_case "$name" "exit $code" "$report"
  grep -F "PASS $probe" "$dir/stdout" >/dev/null || fail_case "$name" "missing PASS" "$report"
  [[ -n "$expect" ]] && { grep -F "service_exit=$expect" "$dir/stdout" >/dev/null || fail_case "$name" "missing service exit $expect" "$report"; }
  grep -F "orphan_before_owner=tracked" "$dir/stdout" >/dev/null || fail_case "$name" "child was not a tracked orphan before stop" "$report"
  [[ "$(uname -s)" == "Darwin" ]] && { grep -F "orphan_before_ppid=1" "$dir/stdout" >/dev/null || fail_case "$name" "child was not adopted by init before stop" "$report"; }
  alive "$bystander" || fail_case "$name" "bystander killed $bystander" "$report"
  if [[ "$ok" == 1 ]]; then echo "PASS $name" | tee -a "$report"; else result=1; fi
}

echo "bash=$(bash --version | head -1)"
echo "root=$root"
echo "bystander=$bystander pgid=$bystander_pgid shell_pgid=$shell_pgid"

run_gap_check fork-gap fork-gap 7
run_gap_check node-gap node-gap 3
run_gap_check relative-fork-gap fork-gap "" "$root/frontend"
run_scenario api-exit exit stay none 1 "E2E服务异常：API退出 code=7"
run_scenario vite-exit stay exit none 1 "E2E服务异常：Vite退出 code=9"
run_scenario signal-term stay stay TERM 0 "E2E服务停止：收到信号，清理本次进程"
run_scenario signal-int stay stay INT 0 "E2E服务停止：收到信号，清理本次进程"
run_scenario signal-during-collect stay stay TERM 0 "E2E服务停止：收到信号，清理本次进程" collect
run_scenario signal-int-during-collect stay stay INT 0 "E2E服务停止：收到信号，清理本次进程" collect
run_scenario unrelated-orphan stay stay TERM 0 "E2E服务停止：收到信号，清理本次进程" orphan
run_scenario diagnostics-missing stay stay INT 0 "E2E服务停止：收到信号，清理本次进程" diagnostics-missing
run_scenario diagnostics-unwritable stay stay TERM 0 "E2E服务停止：收到信号，清理本次进程" diagnostics-unwritable
run_scenario diagnostics-directory stay stay INT 0 "E2E服务停止：收到信号，清理本次进程" diagnostics-directory
run_scenario diagnostics-invalidated stay stay INT 0 "E2E服务停止：收到信号，清理本次进程" diagnostics-invalidated

playwright_sigkill() {
  local name="playwright-sigkill" dir="$work/playwright-sigkill" report="$work/playwright-sigkill/report" code=0
  mkdir -p "$dir"; : >"$work/pids"
  cat >"$dir/launch.mjs" <<'EOF'
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
const [script, dir, bin] = process.argv.slice(2);
const readPid = (n) => existsSync(`${dir}/${n}`) ? readFileSync(`${dir}/${n}`, 'utf8').trim() : '';
const alive = (p) => { if (!/^[1-9][0-9]*$/.test(p)) return false; try { process.kill(Number(p), 0); return true; } catch { return false; } };
const child = spawn(`bash ${JSON.stringify(script)}`, {
  detached: true, shell: true, stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    ...process.env, PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
    SERVE_E2E_DIR: dir, SERVE_E2E_READY_FILE: `${dir}/ready`, SERVE_E2E_api_MODE: 'stay', SERVE_E2E_vite_MODE: 'stay',
    QUALIFICATION_ADMIN_PASSWORD: 'isolated-not-a-secret', QUALIFICATION_API_PORT: '39751', QUALIFICATION_WS_PORT: '39752',
    QUALIFICATION_FRONTEND_PORT: '39753', QUALIFICATION_DEEPSEEK_API_KEY: '', QUALIFICATION_CANCELLATION_E2E: '0',
  },
});
let closed = false; child.on('close', () => { closed = true; }); child.stdout.on('data', () => {}); child.stderr.on('data', () => {});
for (const end = Date.now() + 8000; Date.now() < end && !(readPid('api.pid') && readPid('vite.pid') && readPid('api.child') && readPid('vite.child'));) await new Promise((r) => setTimeout(r, 100));
const [api, vite, apiChild, viteChild] = ['api.pid', 'vite.pid', 'api.child', 'vite.child'].map(readPid);
let killError = '';
try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { killError = e instanceof Error ? e.message : String(e); }
for (const end = Date.now() + 2000; !closed && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
const survivors = [api, vite, apiChild, viteChild].filter(alive);
console.log(`closed=${closed ? 1 : 0}\nkill_error=${killError}\nsurvivors=${survivors.join(',') || 'none'}\napi=${api} vite=${vite} api_child=${apiChild} vite_child=${viteChild} launcher=${child.pid}`);
if (!closed || survivors.length > 0 || killError || !api || !vite || !apiChild || !viteChild) {
  for (const p of [api, vite, apiChild, viteChild]) if (alive(p)) try { process.kill(Number(p), 'SIGKILL'); } catch {}
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  process.exit(1);
}
EOF
  "$real_node" "$dir/launch.mjs" "$script" "$dir" "$bin" >"$dir/stdout" 2>"$dir/stderr" || code=$?
  { echo "scenario=$name"; echo "script_exit=$code"; echo "stdout<<EOF"; cat "$dir/stdout" 2>/dev/null || true; echo "EOF"; echo "stderr<<EOF"; cat "$dir/stderr" 2>/dev/null || true; echo "EOF"; } | tee "$report"
  local ok=1
  [[ "$code" != 0 ]] && fail_case "$name" "launcher close exit=$code" "$report"
  grep -F "closed=1" "$dir/stdout" >/dev/null || fail_case "$name" "parent close did not fire" "$report"
  alive "$bystander" || fail_case "$name" "bystander killed $bystander" "$report"
  if [[ "$ok" == 1 ]]; then echo "PASS $name" | tee -a "$report"; else result=1; fi
  [[ -f "$dir/api.pid" ]] && cat "$dir/api.pid" "$dir/api.child" "$dir/vite.pid" "$dir/vite.child" 2>/dev/null >>"$work/pids" || true
}

playwright_sigkill
if [[ "$result" == 0 ]]; then echo "PASS serve-e2e supervisor"; else echo "FAIL serve-e2e supervisor"; fi
exit "$result"
