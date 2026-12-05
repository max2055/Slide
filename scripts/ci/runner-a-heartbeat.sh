#!/usr/bin/env bash
set -euo pipefail

session="${1:-}"
runner_id="${2:-}"
sha="${3:-}"
repo=max2055/Slide
branch=codex/ci-runner-failover
if [[ $# != 3 || ! "$session" =~ ^[a-f0-9]{24}$ || ! "$runner_id" =~ ^[1-9][0-9]*$ ||
      ! "$sha" =~ ^[a-f0-9]{40}$ ]]; then
  echo 'Usage: runner-a-heartbeat.sh <session> <runner-id> <commit-sha>' >&2
  exit 2
fi
[[ "$(gh api "repos/$repo/git/ref/heads/$branch" --jq .object.sha)" == "$sha" ]]
[[ "$(gh api user --jq .login)" == max2055 ]]
name="slide-failover-$session"
context="slide-ci/runner-a/$session"
report() {
  gh api --method POST "repos/$repo/statuses/$sha" \
    -f "context=$context" -f 'state=success' -f "description=$1" --silent
}
while [[ "$(docker inspect "$name" --format '{{.State.Running}} {{.State.Paused}}' 2>/dev/null || true)" == 'true false' ]]; do
  if state="$(gh api "repos/$repo/actions/runners/$runner_id" \
    --jq "select(.name == \"$name\") | [.status, .busy] | @tsv" 2>/dev/null)"; then
    case "$state" in
      $'online\tfalse') report idle || true ;;
      $'online\ttrue') report busy || true ;;
      $'offline\tfalse'|$'offline\ttrue') report offline || true ;;
    esac
  fi
  sleep 10
done
report offline || true
