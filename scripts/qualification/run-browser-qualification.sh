#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

browser=(pnpm --filter slide-frontend exec playwright test)
bootstrap=(pnpm --filter slide-api exec tsx tests/bootstrap-http.acceptance.ts)

case "${1:-}" in
  tls-auth)
    "${browser[@]}" --config playwright.investigation-tls.config.ts
    "${browser[@]}" release-critical-paths.spec.ts release-security.spec.ts agent-cancellation.spec.ts \
      --grep 'qualification login|qualification security boundary|viewer cannot|Stop cancels' --workers=1
    ;;
  sql-cron)
    "${browser[@]}" release-security.spec.ts sql-console-entry.spec.ts \
      --grep 'direct SQL execution|concurrent approval reviews|approval cancellation and retry|SQL workbench editor' --workers=1
    "${browser[@]}" cron-live.spec.ts --workers=1
    ;;
  runtime)
    bash scripts/qualification/run-agent-runtime.sh --mode mysql --runtime-only
    node --experimental-vm-modules --test frontend/playwright.agent-runtime.config.test.mjs
    "${browser[@]}" agent-runtime.spec.ts --config playwright.agent-runtime.config.ts --workers=1
    ;;
  feedback-streaming)
    case "${CI_FULL_API:-}" in
      true|false) ;;
      *) echo 'CI_FULL_API must be true or false' >&2; exit 2 ;;
    esac
    pnpm --filter slide-api exec tsx --test \
      ../../tests/qualification/investigation-eval.test.ts \
      ../../tests/qualification/investigation-real-eval.test.ts \
      ../../tests/qualification/investigation-quality.test.ts \
      ../../tests/qualification/investigation-runtime.mysql.test.ts
    if [[ "$CI_FULL_API" == false ]]; then
      pnpm --filter slide-api exec vitest run \
        src/investigations/feedback.mysql.test.ts src/investigations/feedback.production.mysql.test.ts
    fi
    "${browser[@]}" --config playwright.streaming-live.config.ts
    ;;
  bootstrap)
    : "${BOOTSTRAP_TEST_MYSQL_PORT:?Dedicated BOOTSTRAP_TEST_MYSQL_PORT required}"
    pnpm --filter slide-api exec vitest run \
      src/config/security-config.test.ts src/migrations/production-bootstrap.mysql.test.ts
    "${bootstrap[@]}" invalid-config
    "${bootstrap[@]}" fresh-install
    ;;
  bootstrap-upgrade)
    : "${BOOTSTRAP_TEST_MYSQL_PORT:?Dedicated BOOTSTRAP_TEST_MYSQL_PORT required}"
    # Each process owns its MySQL schema, HTTP/WS ports, files, and lifecycle.
    "${bootstrap[@]}" legacy-upgrade &
    upgrade_pid=$!
    "${bootstrap[@]}" legacy-takeover &
    takeover_pid=$!
    upgrade_status=0
    takeover_status=0
    wait "$upgrade_pid" || upgrade_status=$?
    wait "$takeover_pid" || takeover_status=$?
    printf 'Legacy upgrade: exit %d; legacy takeover: exit %d\n' "$upgrade_status" "$takeover_status"
    if (( upgrade_status != 0 )); then exit "$upgrade_status"; fi
    exit "$takeover_status"
    ;;
  *)
    echo 'Usage: run-browser-qualification.sh tls-auth|sql-cron|runtime|feedback-streaming|bootstrap|bootstrap-upgrade' >&2
    exit 2
    ;;
esac
