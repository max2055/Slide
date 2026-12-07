#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

full_api="${RECOVERY_FULL_API:-false}"
fast="${SLIDE_CI_LATENCY_FAST:-}"
if [[ "$#" != 1 || ( "$full_api" != true && "$full_api" != false ) ]]; then
  echo 'Usage: RECOVERY_FULL_API=true|false bash scripts/qualification/run-recovery-group.sh {startup|recovery|stability|scenarios}' >&2
  exit 64
fi

run_step() {
  case "$1" in
    startup-readiness) pnpm --filter slide-api exec tsx ../../tests/qualification/startup-readiness.test.ts startup ;;
    database-recovery) pnpm --filter slide-api exec tsx ../../tests/qualification/startup-readiness.test.ts database-recovery ;;
    compose) pnpm --filter slide-api exec tsx ../../tests/qualification/startup-readiness.test.ts compose ;;
    bootstrap-upgrade|failover|backup-restore) bash scripts/qualification/run-environment.sh "$1" ;;
    stability)
      if [[ "$full_api" == true && "$fast" == 1 && "${CI_SCOPE_REUSE_API_QUALIFICATION:-}" == 1 && "${CI_SCOPE_BASELINE:-}" != 1 ]]; then
        bash scripts/qualification/run-environment.sh stability --reuse-api-bounded-queue
      else
        bash scripts/qualification/run-environment.sh stability
      fi
      ;;
    auth-boundary) RECOVERY_SERIAL_MIGRATIONS=true bash scripts/qualification/run-auth-boundary.sh ;;
    *) bash "scripts/qualification/run-$1.sh" ;;
  esac
}

# Each command owns its database/ports. Keep the existing serial groups where
# repeated setup or more parallel schema work on one test host would compete.
# Run every command and report its own status even if a sibling fails.
run_lane() {
  local step began code result=0
  for step in "$@"; do
    began=$SECONDS
    code=0
    printf '[recovery] start %s\n' "$step"
    run_step "$step" || code=$?
    printf '[recovery] finish %s exit=%s elapsed=%ss\n' "$step" "$code" "$((SECONDS - began))"
    if (( code != 0 && result == 0 )); then result=$code; fi
  done
  return "$result"
}

# Give each background lane its own group. Interrupt the entire lane so it
# cannot start a later command after cancellation, and wait for fixture traps.
set -m
pids=()
start_lane() {
  run_lane "$@" &
  pids+=("$!")
}
interrupt() {
  local code="$1" pid
  trap '' INT TERM
  for pid in ${pids[@]+"${pids[@]}"}; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" 2>/dev/null || true; done
  exit "$code"
}
trap 'interrupt 130' INT
trap 'interrupt 143' TERM

case "$1" in
  startup)
    start_lane startup-readiness
    start_lane bootstrap-upgrade pg-collection failover
    start_lane compose
    ;;
  recovery)
    start_lane database-recovery
    start_lane report-recovery
    ;;
  stability)
    start_lane stability
    if [[ "$full_api" == true && "$fast" == 1 ]]; then
      echo '[recovery] full MySQL API candidate owns metric-retention'
      start_lane backup-restore
    else
      start_lane backup-restore metric-retention
    fi
    ;;
  scenarios)
    if [[ "$full_api" == true && "$fast" == 1 ]]; then
      echo '[recovery] full MySQL API candidate owns auth-boundary and investigation-bridges'
      start_lane v23-source
    elif [[ "$full_api" == true ]]; then
      start_lane auth-boundary
      start_lane investigation-bridges
      start_lane v23-source
    else
      start_lane auth-boundary analysis-recovery
      start_lane investigation-bridges instance-removal
      start_lane v23-source alert-event-transitions
    fi
    ;;
  *) echo "Unknown recovery group: $1" >&2; exit 64 ;;
esac

result=0
for pid in "${pids[@]}"; do
  code=0
  wait "$pid" || code=$?
  if (( code != 0 && result == 0 )); then result=$code; fi
done
exit "$result"
