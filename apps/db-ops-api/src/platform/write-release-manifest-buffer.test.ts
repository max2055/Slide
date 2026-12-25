import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { MAX_FILE_BYTES, MAX_FILES } from './source-snapshot-service.js';
import { createSourceBinding } from './deployment-binding.js';

const script = fileURLToPath(new URL('../../../../scripts/release/write-release-manifest.ts', import.meta.url));
const TREE_LIST_BYTES = MAX_FILES * 513, FOUR_MIB = 4 * 1024 * 1024;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'manifest', GIT_AUTHOR_EMAIL: 'manifest@example.com', GIT_COMMITTER_NAME: 'manifest', GIT_COMMITTER_EMAIL: 'manifest@example.com' };
const git = (cwd: string, args: string[], input?: Buffer | string, maxBuffer = 64 * 1024 * 1024) => execFileSync('git', args, { cwd, env: gitEnv, input, encoding: 'utf8', maxBuffer, timeout: 30_000 });
const fillerEntryBytes = (w: number) => `bulk/00000/${'n'.repeat(w)}.ts`.length + 1;
const fillers = (n: number, w: number) => Array.from({ length: n }, (_, i) => ({ path: `bulk/${String(i).padStart(5, '0')}/${'n'.repeat(w)}.ts`, content: 'x' }));
const treeBytes = (dir: string, commit: string) => Buffer.byteLength(git(dir, ['ls-tree', '--full-tree', '-r', '--name-only', '-z', commit]));

async function commitEntries(entries: Array<{ path: string; content: Buffer | string }>) {
  const directory = await mkdtemp(join(tmpdir(), 'slide-manifest-buffer-'));
  git(directory, ['init', '-b', 'main']);
  const lines: string[] = [], ids = process.env.SLIDE_CI_FIXTURE_REUSE === '1' ? new Map<Buffer | string, string>() : undefined;
  for (const e of entries) {
    let sha = ids?.get(e.content);
    if (!sha) {
      const blob = join(directory, '.git', 'fixture-blob'), large = Buffer.byteLength(e.content) > 1024 * 1024;
      if (large) await writeFile(blob, e.content);
      sha = git(directory, large ? ['hash-object', '-w', blob] : ['hash-object', '-w', '--stdin'], large ? undefined : e.content, 1024 * 1024).trim();
      ids?.set(e.content, sha);
    }
    lines.push(`100644 ${sha}\t${e.path}`);
  }
  git(directory, ['update-index', '--index-info'], `${lines.join('\n')}\n`);
  git(directory, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture']);
  return { directory, commit: git(directory, ['rev-parse', 'HEAD']).trim() };
}

function runManifest(directory: string, commit: string, sourcePaths: string) {
  const destination = join(directory, 'RELEASE.json');
  try {
    execFileSync(process.execPath, ['--import', 'tsx', script, destination, 'qualification', commit], { env: { ...gitEnv, SLIDE_SOURCE_PATHS: sourcePaths, GIT_DIR: join(directory, '.git'), GIT_WORK_TREE: directory }, stdio: 'pipe', timeout: 60_000 });
    return { status: 0, stderr: '', destination };
  } catch (error) {
    const failed = error as { status?: number; stderr?: Buffer };
    return { status: failed.status ?? 1, stderr: String(failed.stderr ?? ''), destination };
  }
}

it('writes a manifest for a 32MiB file and a >4MiB tree listing, and preserves exact digests across edge blobs', async () => {
  const count = Math.ceil((FOUR_MIB + 1) / fillerEntryBytes(4000));
  const { directory, commit } = await commitEntries([
    { path: 'apps/keep/large.ts', content: Buffer.alloc(MAX_FILE_BYTES, 0x61) },
    { path: 'secrets/key.ts', content: `export const ${'tok' + 'en'} = "abcdefghijklmnop";\n` },
    { path: 'node_modules/pkg/index.ts', content: 'export const bundled = true;\n' },
    { path: 'apps/keep/.hidden.ts', content: 'export const hidden = true;\n' },
    ...fillers(count, 4000),
  ]);
  try {
    const listed = treeBytes(directory, commit);
    expect([listed > FOUR_MIB, listed <= TREE_LIST_BYTES]).toEqual([true, true]);
    const res = runManifest(directory, commit, 'apps/keep/,secrets/,node_modules/');
    expect(res.status).toBe(0);
    const manifest = JSON.parse(await readFile(res.destination, 'utf8'));
    expect(manifest).toMatchObject({ version: 'qualification', commit, source: { releaseId: 'qualification', commitSha: commit, fileCount: 1, allowedPaths: ['apps/keep/', 'secrets/', 'node_modules/'] } });
    expect(manifest.source.treeDigest).toMatch(/^[a-f0-9]{64}$/);
  } finally { await rm(directory, { recursive: true, force: true }); }

  const files = [
    { path: 'src/empty.ts', content: '' }, { path: 'src/unicode.ts', content: '// 中文🙂\nexport const x = 1;\n' },
    { path: 'src/header.ts', content: 'abc blob 12\n\nend\r\n' }, { path: 'src/last.ts', content: 'no trailing newline' },
  ];
  const edge = await commitEntries(files);
  try {
    const res = runManifest(edge.directory, edge.commit, 'src/');
    expect([res.status, JSON.parse(await readFile(res.destination, 'utf8')).source]).toEqual([0, createSourceBinding('qualification', edge.commit, ['src/'], files)]);
  } finally { await rm(edge.directory, { recursive: true, force: true }); }
}, 120_000);

it.each([
  ['single >32MiB file', [{ path: 'apps/keep/large.ts', content: Buffer.alloc(MAX_FILE_BYTES + 1, 0x61) }], /Error: SOURCE_FILE_TOO_LARGE/, false],
  ['snapshot >32MiB', [{ path: 'apps/keep/a.ts', content: Buffer.alloc(MAX_FILE_BYTES, 0x61) }, { path: 'apps/keep/b.ts', content: 'b' }], /Error: SOURCE_SNAPSHOT_TOO_LARGE/, false],
  ['tree listing >file-count', [{ path: 'apps/keep/ok.ts', content: 'export const value = 1;\n' }, ...fillers(Math.floor(TREE_LIST_BYTES / fillerEntryBytes(8000)) + 2, 8000)], /Error: SOURCE_FILE_COUNT_INVALID/, true],
  ['binary file', [{ path: 'apps/keep/bad.ts', content: Buffer.from('a\0b') }], /SOURCE_BINARY_FILE/, false],
] as const)('rejects %s before writing manifest', async (_label, entries, pattern, checkTree) => {
  const { directory, commit } = await commitEntries([...entries]);
  try {
    if (checkTree) expect(treeBytes(directory, commit)).toBeGreaterThan(TREE_LIST_BYTES);
    const res = runManifest(directory, commit, 'apps/keep/');
    expect([res.status !== 0, pattern.test(res.stderr), res.stderr.includes('spawnSync git ENOBUFS')]).toEqual([true, true, false]);
    await expect(readFile(res.destination)).rejects.toThrow(/ENOENT/);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 120_000);
