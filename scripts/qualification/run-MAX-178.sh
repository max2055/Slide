#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
scenario=MAX-178
spec=e2e/MAX-178-models.spec.ts
container_prefix=slide-max178-ui
frontend_port=51887
if [[ "${1:-}" == "--layout-suite" ]]; then
  shift
  scenario=MAX-185
  spec=e2e/MAX-185-layout.spec.ts
  container_prefix=slide-max185-ui
  frontend_port=51897
fi

container="$container_prefix-$$-$RANDOM"
cleanup() { docker stop --time 10 "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM
docker run --detach --rm --name "$container" --env MYSQL_ALLOW_EMPTY_PASSWORD=yes --publish 127.0.0.1::3306 mysql:8.4 >/dev/null
port="$(docker port "$container" 3306/tcp | awk -F: 'NR==1 {print $NF}')"
ready=0
for _ in $(seq 1 60); do
  if DB_PORT="$port" pnpm --filter slide-api exec node --input-type=module -e '
    import mysql from "mysql2/promise";
    try { const db = await mysql.createConnection({host:"127.0.0.1",port:Number(process.env.DB_PORT),user:"root",password:""}); await db.query("SELECT 1"); await db.end(); } catch { process.exit(1); }
  ' >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then echo "$scenario isolated MySQL unavailable" >&2; exit 1; fi
unset QUALIFICATION_DEEPSEEK_API_KEY
export DB_HOST=127.0.0.1 DB_PORT="$port" DB_USER=root DB_PASSWORD=''
export QUALIFICATION_FRONTEND_PORT="$frontend_port"
export QUALIFICATION_API_PORT="$((frontend_port + 1))" QUALIFICATION_WS_PORT="$((frontend_port + 2))"
export QUALIFICATION_CANCELLATION_E2E=1 QUALIFICATION_CANCELLABLE_LLM_PORT="$((frontend_port + 3))"
export QUALIFICATION_ADMIN_PASSWORD='max178-isolated-fixture' MAX178_ISOLATED_MYSQL=1
export PLAYWRIGHT_MANAGED_ENV=1
pnpm --filter slide-frontend exec playwright test --config playwright.config.ts "$spec" --workers=1 --timeout=90000 --output="./test-results-$scenario" --trace=off "$@"
