#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${WORKSPACE_MYSQL_CONTAINER:?}"
: "${WORKSPACE_MYSQL_PASSWORD:?}"
: "${GITHUB_ENV:?}"

prepare_mysql() {
  local check mapping port started=$SECONDS
  docker run --detach --name "$WORKSPACE_MYSQL_CONTAINER" \
    --env MYSQL_ROOT_PASSWORD="$WORKSPACE_MYSQL_PASSWORD" \
    --publish 127.0.0.1::3306 mysql:8.4 >/dev/null || return

  for ((check=0; check<50; check++)); do
    if docker exec --env MYSQL_PWD="$WORKSPACE_MYSQL_PASSWORD" "$WORKSPACE_MYSQL_CONTAINER" \
      mysql --protocol=tcp -h 127.0.0.1 -u root -e 'SELECT 1' >/dev/null 2>&1; then
      mapping="$(docker port "$WORKSPACE_MYSQL_CONTAINER" 3306/tcp)" || return
      port="${mapping##*:}"
      if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]]; then
        echo 'Workspace MySQL did not publish a loopback port.' >&2
        return 1
      fi
      printf 'WORKSPACE_MYSQL_PORT=%s\n' "$port" >> "$GITHUB_ENV"
      printf 'Workspace MySQL ready in %ss\n' "$((SECONDS - started))"
      return
    fi
    sleep 2
  done

  echo 'Workspace MySQL did not accept an authenticated query.' >&2
  docker logs --tail 40 "$WORKSPACE_MYSQL_CONTAINER" >&2 || true
  return 1
}

prepare_mysql &
mysql=$!
result=0
(pnpm install --frozen-lockfile && bash scripts/qualification/install-ci-chromium.sh) || result=1
wait "$mysql" || result=1
exit "$result"
