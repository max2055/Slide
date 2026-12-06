#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

# A runner has one image store even when its isolated test containers start
# concurrently. Finish the shared pull once while pnpm prepares the workspace.
docker pull mysql:8.4 &
pull=$!
result=0
pnpm install --frozen-lockfile || result=1
wait "$pull" || result=1
exit "$result"
