#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

playwright=(pnpm --filter slide-frontend exec playwright)
probe=(pnpm --filter slide-frontend exec node --input-type=module -e
  'import { chromium } from "@playwright/test"; const browser = await chromium.launch(); await browser.close();')

"${playwright[@]}" install chromium
if ! "${probe[@]}"; then
  # Fresh hosted images include the libraries; keep the supported installer
  # available when the image and the pinned browser revision differ.
  "${playwright[@]}" install --with-deps chromium
  "${probe[@]}"
fi
