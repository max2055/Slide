#!/usr/bin/env bash
set -euo pipefail
exec bash "$(dirname "$0")/run-MAX-178.sh" --layout-suite "$@"
