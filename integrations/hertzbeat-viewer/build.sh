#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf '用法: %s <HertzBeat Git 检出目录> <空的产物目录>\n' "$0" >&2
  exit 2
fi

viewer_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
slide_dir="$(cd "$viewer_dir/../.." && pwd)"
upstream_dir="$(cd "$1" && pwd)"
output_dir="$(cd "$2" && pwd)"
upstream_commit=0fe1c4c4e09cd2b08fee38969961648092d6b1cf

if [[ -n "$(find "$output_dir" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
  printf '产物目录必须为空: %s\n' "$output_dir" >&2
  exit 2
fi

scratch="$(mktemp -d "${TMPDIR:-/tmp}/slide-hertzbeat-viewer.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT

git -C "$upstream_dir" archive "$upstream_commit" LICENSE NOTICE web-app | tar -x -C "$scratch"
(
  cd "$scratch"
  git apply "$viewer_dir/upstream.patch"
)
cd "$scratch/web-app"
cp -R "$viewer_dir/viewer" src/slide-viewer
cp "$slide_dir/frontend/src/app/styles/tokens.css" src/slide-viewer/tokens.css
cp "$slide_dir/frontend/src/app/ui/components/hertzbeat-viewer-protocol.ts" src/slide-viewer/
cp "$viewer_dir"/tsconfig.viewer*.json .

node - "$viewer_dir/target.json" <<'NODE'
const fs = require('node:fs');
const configFile = 'angular.json';
const workspace = JSON.parse(fs.readFileSync(configFile, 'utf8'));
workspace.projects['hertzbeat-web-app'].architect['slide-viewer'] = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
fs.writeFileSync(configFile, JSON.stringify(workspace, null, 2) + '\n');
NODE

(cd "$slide_dir" && corepack pnpm --dir "$scratch/web-app" install --frozen-lockfile --ignore-scripts)
node ./node_modules/@angular/cli/bin/ng.js run hertzbeat-web-app:slide-viewer

test -s dist-slide-viewer/browser/index.html
cp -R dist-slide-viewer/browser/. "$output_dir"
cp dist-slide-viewer/3rdpartylicenses.txt "$scratch/LICENSE" "$scratch/NOTICE" "$output_dir"
printf 'HertzBeat 查看器产物: %s\n' "$output_dir"
