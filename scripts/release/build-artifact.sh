#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
bash scripts/release/assert-clean-source.sh

commit="$(git rev-parse HEAD)"
version="${RELEASE_VERSION:-0.9.0-${commit:0:12}}"
output_dir="${RELEASE_OUTPUT_DIR:-$root/.artifacts}"
artifact="slide-${version}.tar.gz"
max_artifact_bytes=300000000
staging="$(mktemp -d "${TMPDIR:-/tmp}/slide-release.XXXXXX")"
temporary_dirs=("$staging")
trap 'rm -rf "${temporary_dirs[@]}"' EXIT

frontend_dist=frontend/dist
if [[ -n "${RELEASE_PREPARED_FRONTEND:-}" ]]; then
  frontend_dist="$RELEASE_PREPARED_FRONTEND/dist"
  if [[ ! -f "$frontend_dist/index.html" || ! -f "$RELEASE_PREPARED_FRONTEND/commit" ||
        "$(cat "$RELEASE_PREPARED_FRONTEND/commit")" != "$commit" ]]; then
    echo 'RELEASE_PREPARED_FRONTEND_INVALID: expected a frontend build for this commit.' >&2
    exit 1
  fi
else
  VITE_SLIDE_BUILD_ID="$commit" pnpm --filter slide-frontend build
fi
mkdir -p "$staging/slide/frontend"
git archive HEAD | tar -xf - -C "$staging/slide"
cp -R "$frontend_dist" "$staging/slide/frontend/dist"
manifest_args=("$staging/slide/RELEASE.json" "$version" "$commit")
if [[ "${SLIDE_CI_LATENCY_FAST:-}" == 1 && -n "${RELEASE_PREPARED_FRONTEND:-}" && -z "${SLIDE_SOURCE_PATHS:-}" ]]; then
  node scripts/release/write-release-manifest.ts "${manifest_args[@]}"
else
  pnpm --filter slide-api exec tsx ../../scripts/release/write-release-manifest.ts "${manifest_args[@]}"
fi

mkdir -p "$output_dir"
# Keep the package and checksum private until both are ready for the output directory.
package_staging="$(mktemp -d "$output_dir/.slide-release.XXXXXX")"
temporary_dirs+=("$package_staging")
COPYFILE_DISABLE=1 tar -czf "$package_staging/$artifact" -C "$staging" slide
artifact_bytes="$(wc -c < "$package_staging/$artifact")"
if (( artifact_bytes > max_artifact_bytes )); then
  printf 'RELEASE_ARTIFACT_TOO_LARGE: %s is %d bytes (maximum %d)\n' "$artifact" "$artifact_bytes" "$max_artifact_bytes" >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$package_staging" && sha256sum "$artifact" > "$artifact.sha256")
else
  (cd "$package_staging" && shasum -a 256 "$artifact" > "$artifact.sha256")
fi
if [[ -d "$output_dir/$artifact" || -d "$output_dir/$artifact.sha256" ]]; then
  printf 'RELEASE_OUTPUT_CONFLICT: expected file destinations for %s and its checksum\n' "$artifact" >&2
  exit 1
fi
mv -f "$package_staging/$artifact" "$package_staging/$artifact.sha256" "$output_dir/"
printf 'Release artifact %s is %d bytes (maximum %d)\n' "$artifact" "$artifact_bytes" "$max_artifact_bytes" >&2
printf '%s\n' "$output_dir/$artifact"
