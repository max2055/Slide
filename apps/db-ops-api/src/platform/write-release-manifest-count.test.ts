import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { MAX_FILES } from './source-snapshot-service.js';

const script = fileURLToPath(new URL('../../../../scripts/release/write-release-manifest.ts', import.meta.url));
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'manifest', GIT_AUTHOR_EMAIL: 'manifest@example.com', GIT_COMMITTER_NAME: 'manifest', GIT_COMMITTER_EMAIL: 'manifest@example.com' };
const git = (cwd: string, args: string[], input?: string) => execFileSync('git', args, { cwd, env: gitEnv, input, encoding: 'utf8' });

async function withRepo(count: number, fn: (r: { status: number; stderr: string; destination: string; calls: string; commit: string }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'slide-manifest-count-'));
  try {
    git(dir, ['init', '-b', 'main']);
    const content = 'export x=1\n';
    if (process.env.SLIDE_CI_FIXTURE_REUSE === '1') {
      const blob = git(dir, ['hash-object', '-w', '--stdin'], content).trim();
      git(dir, ['update-index', '--index-info'], `${Array.from({ length: count }, (_, i) => `100644 ${blob}\tsrc/f${i}.ts`).join('\n')}\n`);
    } else {
      mkdirSync(join(dir, 'src'));
      for (let i = 0; i < count; i++) writeFileSync(join(dir, 'src', `f${i}.ts`), content);
      git(dir, ['add', 'src']);
    }
    git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture']);
    const commit = git(dir, ['rev-parse', 'HEAD']).trim();
    const destination = join(dir, 'RELEASE.json'), bin = join(dir, 'bin'), calls = join(dir, 'git-calls');
    mkdirSync(bin);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const wrapper = join(bin, 'git');
    writeFileSync(wrapper, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$MANIFEST_GIT_LOG"\nexec "$MANIFEST_REAL_GIT" "$@"\n');
    chmodSync(wrapper, 0o755);
    let status = 0, stderr = '';
    try {
      execFileSync(process.execPath, ['--import', 'tsx', script, destination, 'qualification', commit], {
        env: { ...gitEnv, PATH: `${bin}:${process.env.PATH}`, MANIFEST_GIT_LOG: calls, MANIFEST_REAL_GIT: realGit, SLIDE_SOURCE_PATHS: 'src/', GIT_DIR: join(dir, '.git'), GIT_WORK_TREE: dir },
        stdio: 'pipe', timeout: 60_000,
      });
    } catch (e: any) { status = e.status ?? 1; stderr = String(e.stderr ?? ''); }
    await fn({ status, stderr, destination, calls, commit });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

it.each([4000, 4001, MAX_FILES])('the release manifest script binds %i files inside the snapshot contract', count => withRepo(count, async r => {
  expect(r.status).toBe(0);
  expect((await readFile(r.calls, 'utf8')).trim().split('\n')).toEqual(['ls-tree', 'cat-file', 'cat-file']);
  const manifest = JSON.parse(await readFile(r.destination, 'utf8'));
  expect(manifest).toMatchObject({ version: 'qualification', commit: r.commit, source: { releaseId: 'qualification', commitSha: r.commit, fileCount: count, allowedPaths: ['src/'] } });
  const content = 'export x=1\n', digest = createHash('sha256').update(content).digest('hex');
  const descriptors = Array.from({ length: count }, (_, i) => `src/f${i}.ts`).sort().map(path => ({ path, digest, bytes: Buffer.byteLength(content) }));
  expect(manifest.source.treeDigest).toBe(createHash('sha256').update(JSON.stringify(descriptors)).digest('hex'));
}), 60_000);

it('the release manifest script rejects one file past the snapshot count', () => withRepo(MAX_FILES + 1, async r => {
  expect(r.status).not.toBe(0);
  expect(r.stderr).toMatch(/Error: SOURCE_FILE_COUNT_INVALID/);
  expect(r.stderr).not.toContain('spawnSync git ENOBUFS');
  expect((await readFile(r.calls, 'utf8')).trim()).toBe('ls-tree');
  await expect(readFile(r.destination)).rejects.toThrow(/ENOENT/);
}), 60_000);
