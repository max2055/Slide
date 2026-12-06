import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const archiveName = 'slide-boundary-test.tar.gz';
const checksumName = `${archiveName}.sha256`;
const maxArchiveBytes = 300_000_000;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'slide-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const tmp = join(root, 'temp');
  const output = join(root, 'output with spaces');
  const scripts = join(root, 'scripts', 'release');
  for (const dir of [bin, tmp, output, scripts]) mkdirSync(dir, { recursive: true });
  for (const name of ['assert-clean-source.sh', 'build-artifact.sh', 'write-release-manifest.ts']) {
    copyFileSync(new URL(`../release/${name}`, import.meta.url), join(scripts, name));
  }

  const stub = (name, script) => writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  stub('git', `case "$1 $2" in
  'rev-parse --show-toplevel') pwd ;;
  'rev-parse HEAD') printf '%040d\\n' 0 ;;
  'status --porcelain'|'archive HEAD') exit 0 ;;
  *) exit 99 ;;
esac`);
  stub('pnpm', `case "$2" in
  slide-frontend) mkdir -p frontend/dist ;;
  slide-api) printf '{}\\n' > "$6" ;;
  *) exit 99 ;;
esac`);
  // A sparse file exercises the real byte check without building a 300 MB archive.
  stub('tar', `case "$1" in
  -xf) cat >/dev/null ;;
  -czf) exec "$RELEASE_TEST_NODE" -e '
    const { closeSync, openSync, readFileSync, truncateSync } = require("node:fs");
    const archive = process.argv[1];
    if (process.env.RELEASE_TEST_MANIFEST) {
      const actual = JSON.parse(readFileSync(process.argv[2] + "/slide/RELEASE.json", "utf8"));
      require("node:assert/strict").deepEqual(actual, JSON.parse(process.env.RELEASE_TEST_MANIFEST));
    }
    closeSync(openSync(archive, "w"));
    truncateSync(archive, Number(process.env.RELEASE_TEST_BYTES));
  ' "$2" "$4" ;;
  *) exit 99 ;;
esac`);

  return {
    output,
    tmp,
    stub,
    build(bytes, env = {}) {
      return spawnSync('bash', [join(scripts, 'build-artifact.sh')], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: tmp,
          RELEASE_OUTPUT_DIR: output,
          RELEASE_VERSION: 'boundary-test',
          RELEASE_TEST_BYTES: String(bytes),
          RELEASE_TEST_NODE: process.execPath,
          SLIDE_CI_LATENCY_FAST: '',
          SLIDE_SOURCE_PATHS: '',
          ...env,
        },
      });
    },
  };
}

function previousRelease(output) {
  const content = 'previous release';
  const digest = createHash('sha256').update(content).digest('hex');
  const checksum = `${digest}  ${archiveName}\n`;
  writeFileSync(join(output, archiveName), content);
  writeFileSync(join(output, checksumName), checksum);
  return () => {
    assert.deepEqual(readdirSync(output).sort(), [archiveName, checksumName]);
    assert.equal(readFileSync(join(output, archiveName), 'utf8'), content);
    assert.equal(readFileSync(join(output, checksumName), 'utf8'), checksum);
  };
}

test('release publishes the archive and checksum exactly at the byte limit', t => {
  const { build, output, tmp } = fixture(t);
  const result = build(maxArchiveBytes);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), join(output, archiveName));
  assert.equal(statSync(join(output, archiveName)).size, maxArchiveBytes);
  assert.match(readFileSync(join(output, checksumName), 'utf8'), /^[a-f0-9]{64}  slide-boundary-test\.tar\.gz\n$/);
  assert.deepEqual(readdirSync(output).sort(), [archiveName, checksumName]);
  assert.deepEqual(readdirSync(tmp), []);
});

test('release rejects an archive one byte over the limit and leaves no output', t => {
  const { build, output, tmp } = fixture(t);
  const result = build(maxArchiveBytes + 1);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RELEASE_ARTIFACT_TOO_LARGE.*300000001.*300000000/);
  assert.deepEqual(readdirSync(output), []);
  assert.deepEqual(readdirSync(tmp), []);
});

test('release reuses only a complete frontend prepared for the current commit', t => {
  const { build, output, stub } = fixture(t);
  const prepared = join(output, '..', 'prepared frontend');
  mkdirSync(join(prepared, 'dist'), { recursive: true });
  writeFileSync(join(prepared, 'dist', 'index.html'), 'test frontend');
  writeFileSync(join(prepared, 'commit'), `${'1'.repeat(40)}\n`);
  const env = { RELEASE_PREPARED_FRONTEND: prepared, SLIDE_CI_LATENCY_FAST: '1' };
  const mismatched = build(1024, env);
  assert.notEqual(mismatched.status, 0);
  assert.match(mismatched.stderr, /RELEASE_PREPARED_FRONTEND_INVALID/);
  assert.deepEqual(readdirSync(output), []);
  writeFileSync(join(prepared, 'commit'), `${'0'.repeat(40)}\n`);
  stub('pnpm', 'exit 63');
  const reused = build(1024, {
    ...env,
    RELEASE_TEST_MANIFEST: JSON.stringify({ version: 'boundary-test', commit: '0'.repeat(40), node: process.version }),
  });
  assert.equal(reused.status, 0, reused.stderr);
  assert.deepEqual(readdirSync(output).sort(), [archiveName, checksumName]);
});

test('a prepared frontend retains the dependency-backed source binding entry point when requested', t => {
  const { build, output, stub } = fixture(t);
  const prepared = join(output, '..', 'prepared frontend');
  mkdirSync(join(prepared, 'dist'), { recursive: true });
  writeFileSync(join(prepared, 'dist', 'index.html'), 'test frontend');
  writeFileSync(join(prepared, 'commit'), `${'0'.repeat(40)}\n`);
  stub('pnpm', `case "$2" in
  slide-frontend) exit 63 ;;
  slide-api)
    test "$SLIDE_SOURCE_PATHS" = 'frontend/src/' || exit 64
    printf '{"source":true}\\n' > "$6" ;;
  *) exit 99 ;;
esac`);
  const bound = build(1024, {
    RELEASE_PREPARED_FRONTEND: prepared,
    SLIDE_CI_LATENCY_FAST: '1',
    SLIDE_SOURCE_PATHS: 'frontend/src/',
    RELEASE_TEST_MANIFEST: '{"source":true}',
  });
  assert.equal(bound.status, 0, bound.stderr);
});

test('release preserves the previous archive and checksum on oversize or checksum failure', t => {
  const { build, output, stub, tmp } = fixture(t);
  const assertPrevious = previousRelease(output);
  assert.notEqual(build(maxArchiveBytes + 1).status, 0);
  assertPrevious();
  stub('sha256sum', 'exit 23');
  assert.equal(build(1024).status, 23);
  assertPrevious();
  assert.deepEqual(readdirSync(tmp), []);
});

test('release leaves the previous archive in place if the checksum destination is a directory', t => {
  const { build, output } = fixture(t);
  writeFileSync(join(output, archiveName), 'previous release');
  mkdirSync(join(output, checksumName));
  const result = build(1024);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RELEASE_OUTPUT_CONFLICT/);
  assert.equal(readFileSync(join(output, archiveName), 'utf8'), 'previous release');
  assert.deepEqual(readdirSync(output).sort(), [archiveName, checksumName]);
});
