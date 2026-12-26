#!/usr/bin/env bash
set -euo pipefail

scenario="${1:-}"
case "$scenario" in bootstrap-upgrade|failover|backup-restore|stability) ;; *) echo "usage: $0 {bootstrap-upgrade|failover|backup-restore|stability}" >&2; exit 64 ;; esac
shift
if (( $# > 0 )) && [[ "$scenario" != stability || "$#" != 1 || "$1" != --reuse-api-bounded-queue ]]; then
  echo 'Unexpected environment qualification arguments' >&2; exit 64
fi

root="$(cd "$(dirname "$0")/../.." && pwd)"; cd "$root"
run_id="$(date +%s)-$RANDOM" container="slide-qualification-${run_id}" database="slide_qualification_${run_id//-/}" password="qualification-root-${run_id}" port=""
cleanup() { docker rm -f "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

docker run --detach --rm --name "$container" --env "MYSQL_ROOT_PASSWORD=$password" --publish 127.0.0.1::3306 mysql:8.4 >/dev/null
port="$(docker port "$container" 3306/tcp | awk -F: 'NR==1 { print $NF }')"
if [[ -z "$port" ]]; then echo "unable to resolve qualification MySQL port" >&2; exit 1; fi

stable_checks=0
for _ in $(seq 1 60); do
  if DB_HOST=127.0.0.1 DB_PORT="$port" DB_USER=root DB_PASSWORD="$password" pnpm --filter slide-api exec node -e \
    'import("mysql2/promise").then(async ({default:mysql}) => { const c = await mysql.createConnection({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),user:process.env.DB_USER,password:process.env.DB_PASSWORD}); await c.query("SELECT 1"); await c.end(); })' >/dev/null 2>&1; then
    stable_checks=$((stable_checks + 1))
    if [[ "$stable_checks" -ge 3 ]]; then break; fi
  else stable_checks=0; fi
  sleep 1
done
if [[ "$stable_checks" -lt 3 ]]; then echo "qualification MySQL did not become stable on the published port" >&2; exit 1; fi

run_api() { local target_db="$1"; shift; DB_HOST=127.0.0.1 DB_PORT="$port" DB_USER=root DB_PASSWORD="$password" DB_NAME="$target_db" pnpm --filter slide-api exec "$@"; }

run_api "$database" tsx init-db.ts
if [[ "$scenario" == "bootstrap-upgrade" ]]; then
  run_api "$database" tsx init-db.ts
  AUDIT_UPGRADE_CONTAINER="$container" run_api "$database" vitest run src/migrations/audit-upgrade.mysql.test.ts
fi
run_api "$database" tsx ../../tests/qualification/assert-bootstrap.ts
case "$scenario" in
  failover) run_api "$database" tsx ../../tests/qualification/assert-failover.ts ;;
  stability) run_api "$database" tsx ../../tests/qualification/assert-stability.ts "$@" ;;
  backup-restore)
    backup="$(mktemp "${TMPDIR:-/tmp}/slide-qualification-backup.XXXXXX.sql")" restore_database="${database}_restore"
    trap 'rm -f "$backup"; cleanup' EXIT INT TERM
    run_api "$database" tsx ../../tests/qualification/assert-backup-restore.ts seed
    docker exec -e "MYSQL_PWD=$password" "$container" mysqldump -uroot "$database" > "$backup"
    docker exec -e "MYSQL_PWD=$password" "$container" mysql -uroot -e "CREATE DATABASE \`$restore_database\` DEFAULT CHARACTER SET utf8mb4"
    docker exec -i -e "MYSQL_PWD=$password" "$container" mysql -uroot "$restore_database" < "$backup"
    run_api "$restore_database" tsx ../../tests/qualification/assert-backup-restore.ts verify ;;
esac
echo "qualification $scenario passed: database=$database"
