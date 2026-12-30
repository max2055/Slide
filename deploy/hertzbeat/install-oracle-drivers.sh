#!/usr/bin/env bash
# Download matched Oracle JDBC (ojdbc8) and Globalization (orai18n) JARs into a HertzBeat ext-lib directory.
# Non-Unicode Oracle character sets (for example ZHS16GBK) fail with ORA-17056 unless orai18n.jar is paired with ojdbc8.jar.
set -euo pipefail

DEST_DIR="${1:-}"
VERSION="${2:-${ORACLE_JDBC_VERSION:-19.33.0.0}}"
MAVEN_BASE="${MAVEN_CENTRAL_BASE_URL:-https://repo1.maven.org/maven2}"

if [ -z "${DEST_DIR}" ]; then
  echo "Usage: $0 <ext-lib-dir> [oracle-jdbc-version]" >&2
  echo "Example: $0 ./distribution/ext-lib 19.33.0.0" >&2
  exit 2
fi

if ! [[ "${VERSION}" =~ ^[0-9]+(\.[0-9]+){1,4}$ ]]; then
  echo "Invalid Oracle JDBC version: ${VERSION}" >&2
  exit 2
fi

mkdir -p "${DEST_DIR}"

download_jar() {
  local group_path="$1"
  local artifact="$2"
  local expected_sha="$3"
  local filename="${artifact}-${VERSION}.jar"
  local url="${MAVEN_BASE}/${group_path}/${artifact}/${VERSION}/${filename}"
  local target="${DEST_DIR}/${filename}"
  local tmp="${target}.tmp.$$"

  echo "[hertzbeat-oracle-drivers] downloading ${url}"
  curl -fsSL "${url}" -o "${tmp}"
  if [ ! -s "${tmp}" ]; then
    rm -f "${tmp}"
    echo "Downloaded empty file from ${url}" >&2
    exit 1
  fi
  if [ -n "${expected_sha}" ]; then
    local actual_sha
    if command -v sha256sum >/dev/null 2>&1; then
      actual_sha="$(sha256sum "${tmp}" | awk '{print $1}')"
    else
      actual_sha="$(shasum -a 256 "${tmp}" | awk '{print $1}')"
    fi
    if [ "${actual_sha}" != "${expected_sha}" ]; then
      rm -f "${tmp}"
      echo "SHA-256 mismatch for ${filename}: expected ${expected_sha}, got ${actual_sha}" >&2
      exit 1
    fi
  fi
  mv -f "${tmp}" "${target}"
  echo "[hertzbeat-oracle-drivers] installed ${target}"
}

download_jar "com/oracle/database/jdbc" "ojdbc8" "${OJDBC8_SHA256:-}"
download_jar "com/oracle/database/nls" "orai18n" "${ORAI18N_SHA256:-}"

ls -lh "${DEST_DIR}/ojdbc8-${VERSION}.jar" "${DEST_DIR}/orai18n-${VERSION}.jar"
