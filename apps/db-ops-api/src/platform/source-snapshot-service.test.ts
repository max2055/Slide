import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceSnapshotService, assertSourceContent, sourceContentWarnings, MAX_SNAPSHOT_BYTES } from './source-snapshot-service.js';

const roots: string[] = [];
const commit = 'a'.repeat(40);
const signKey = ['test-signing', 'key-not-production-123456'].join('-');
const pw = 'pass' + 'word';
const tk = 'to' + 'ken';
const pgUrl = ['postgres://fixture', 'example@db:5432/test'].join(':');

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'slide-source-test-')); roots.push(root);
  const service = new SourceSnapshotService(root, signKey);
  const manifest = await service.publish({ releaseId: 'release-1', commitSha: commit, projectId: '7' }, [{ path: 'src/example.ts', content: 'export function inspect() { return 1; }\n' }]);
  return { root, service, manifest };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });

describe('source snapshot boundary', () => {
  it('rejects reserved root manifest names, permits nested manifest, and accepts GitHub identities', async () => {
    const { root, service } = await setup();
    const id = { releaseId: 'reserved-name', commitSha: commit, projectId: '7' };
    for (const path of ['manifest.json', 'Manifest.json', 'MANIFEST.json', 'manifest.json/child.ts']) {
      await expect(service.publish(id, [{ path, content: '{}' }])).rejects.toThrow('SOURCE_PATH_INVALID');
    }
    await expect(readFile(join(root, id.releaseId, 'manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const files = [{ path: 'src/manifest.json', content: '{"name":"source"}' }];
    const manifest = await service.publish(id, files);
    expect((await service.read(id.releaseId, manifest, 'src/manifest.json', 1, 1)).content).toBe(files[0].content);
    expect(await service.publish(id, files)).toEqual(manifest);
    const gh = await service.publish({ releaseId: 'github-release', commitSha: commit, projectId: 'max2055/Slide' }, [{ path: 'src/example.ts', content: 'export const ok = true;\n' }]);
    expect(gh.projectId).toBe('max2055/Slide');
  });

  it('keeps flagged and larger source files readable with signed advisory warnings', async () => {
    const { service, root } = await setup();
    const files = [
      { path: 'src/config.json', content: `{"${pw}":"fixture-sensitive-value"}` },
      { path: 'src/large.ts', content: 'export const large = 1;\n' + '// fixture padding\n'.repeat(40_000) },
      { path: 'src/template.yaml', content: 'template: [unfinished' },
    ];
    const manifest = await service.publish({ releaseId: 'advisory', commitSha: commit, projectId: 'group/repo' }, files);
    expect(await service.publish({ releaseId: 'advisory', commitSha: commit, projectId: 'group/repo' }, files)).toEqual(manifest);
    expect(manifest).toMatchObject({ completeness: 'complete', skippedFiles: [], warnings: [
      { path: 'src/config.json', reason: 'SOURCE_SENSITIVE_CONTENT' },
      { path: 'src/large.ts', reason: 'SOURCE_LARGE_FILE' },
      { path: 'src/template.yaml', reason: 'SOURCE_CONFIG_UNSCANNABLE' },
    ] });
    for (const f of files) expect((await service.read('advisory', manifest, f.path, 1, 1)).content).toBe(f.content.split('\n')[0]);
    expect(await service.search('advisory', manifest, pw)).toHaveLength(1);
    expect(await service.symbols('advisory', manifest, 'large')).toHaveLength(1);
    const p = join(root, 'advisory', 'manifest.json');
    await chmod(p, 0o600); await writeFile(p, JSON.stringify({ ...manifest, warnings: [] }));
    await expect(service.manifest('advisory')).rejects.toThrow('SOURCE_SNAPSHOT_UNTRUSTED');
  });

  it('marks JSON, YAML and escaped sensitive keys without blocking and ignores ordinary dependency names', () => {
    for (const [path, content] of [
      ['src/config.json', `{"${pw}":"dummy-sensitive-value"}`], ['src/config.yaml', `${pw}: dummy-sensitive-value`],
      ['src/config.json', `{"${pw}":12345678}`], ['src/config.yaml', `${pw}: 12345678`], ['src/config.yaml', `${pw}: false`],
      ['src/config.json', '{"pass\\u0077ord":"dummy-sensitive-value"}'], ['src/config.yaml', `auth:\n  ${tk}: |\n    dummy-sensitive-value`],
      ['src/config.ts', `const ${tk} = \`dummy-sensitive-value\`;`], ['src/config.ts', `const url = "${pgUrl}";`],
    ]) {
      expect(() => assertSourceContent(content, path)).not.toThrow();
      expect(sourceContentWarnings(content, path)).toContain('SOURCE_SENSITIVE_CONTENT');
    }
    expect(sourceContentWarnings('{"jsonweb' + tk + '":"^9.0.2"}', 'package.json')).toEqual([]);
  });

  it('enforces idempotency, signs omissions, reads symbols, and rejects traversal or tampering', async () => {
    const { root, service, manifest } = await setup();
    const id = { releaseId: 'release-1', commitSha: commit, projectId: '7' };
    expect(await service.publish(id, [{ path: 'src/example.ts', content: 'export function inspect() { return 1; }\n' }])).toEqual(manifest);
    await expect(service.publish(id, [{ path: 'src/example.ts', content: 'changed' }])).rejects.toThrow('SOURCE_SNAPSHOT_UNTRUSTED');

    const partial = await service.publish({ releaseId: 'partial', commitSha: commit, projectId: 'group/repo', repository: { origin: 'http://gitlab.internal', provider: 'gitlab', ref: 'main', allowedPaths: ['src/'] } },
      [{ path: 'src/a.ts', content: 'export const safe = true;' }], [{ path: 'src/private.json', reason: 'SOURCE_SENSITIVE_CONTENT' }]);
    expect(await service.manifest('partial')).toEqual(partial);
    const pp = join(root, 'partial', 'manifest.json');
    await chmod(pp, 0o600); await writeFile(pp, JSON.stringify({ ...partial, completeness: 'complete', skippedFiles: [] }));
    await expect(service.manifest('partial')).rejects.toThrow('SOURCE_SNAPSHOT_UNTRUSTED');

    const binding = { commitSha: commit, treeDigest: manifest.treeDigest };
    const r = await service.read('release-1', binding, 'src/example.ts', 1, 1);
    expect(r.content).toContain('function inspect'); expect(r.fileDigest).toHaveLength(64);
    expect(await service.search('release-1', binding, 'inspect')).toHaveLength(1);
    expect(await service.symbols('release-1', binding, 'inspect')).toEqual([expect.objectContaining({ name: 'inspect', path: 'src/example.ts', line: 1 })]);

    await expect(service.read('release-1', binding, '../secret', 1, 1)).rejects.toThrow('SOURCE_PATH_INVALID');
    await expect(service.read('release-1', { ...binding, commitSha: 'b'.repeat(40) }, 'src/example.ts', 1, 1)).rejects.toThrow('SOURCE_SNAPSHOT_UNTRUSTED');
    await expect(service.read('release-1', binding, 'src/missing.ts', 1, 1)).rejects.toThrow('SOURCE_PATH_NOT_ALLOWED');
    await expect(service.read('release-1', binding, 'src/example.ts', 1, 201)).rejects.toThrow('SOURCE_REGION_INVALID');

    await chmod(join(root, 'release-1', 'src/example.ts'), 0o600);
    await writeFile(join(root, 'release-1', 'src/example.ts'), 'changed');
    await expect(service.read('release-1', binding, 'src/example.ts', 1, 1)).rejects.toThrow('SOURCE_SNAPSHOT_UNTRUSTED');
    const mp = join(root, 'release-1', 'manifest.json'); const parsed = JSON.parse(await readFile(mp, 'utf8'));
    parsed.signature = '0'.repeat(64); await chmod(mp, 0o600); await writeFile(mp, JSON.stringify(parsed));
    await expect(service.manifest('release-1', binding)).rejects.toThrow('SOURCE_SNAPSHOT_UNTRUSTED');
  });

  it('keeps path, binary, resource, duplicate and symlink boundaries', async () => {
    const { root, service, manifest } = await setup();
    const id = { releaseId: 'release-2', commitSha: commit, projectId: '7' };
    for (const [files, err] of [
      [[{ path: '.env', content: 'value' }], 'SOURCE_PATH_INVALID'],
      [[{ path: 'src/a.ts', content: '\0binary' }], 'SOURCE_BINARY_FILE'],
      [[{ path: 'src/a.ts', content: 'x'.repeat(MAX_SNAPSHOT_BYTES + 1) }], 'SOURCE_FILE_TOO_LARGE'],
      [[{ path: 'src/a.ts', content: 'x'.repeat(MAX_SNAPSHOT_BYTES / 2 + 1) }, { path: 'src/b.ts', content: 'x'.repeat(MAX_SNAPSHOT_BYTES / 2) }], 'SOURCE_SNAPSHOT_TOO_LARGE'],
      [[{ path: 'src/a.ts', content: '' }, { path: 'src/a.ts', content: '' }], 'SOURCE_DUPLICATE_PATH'],
    ] as const) await expect(service.publish(id, [...files])).rejects.toThrow(err);
    await rm(join(root, 'release-1', 'src/example.ts')); await symlink('/etc/hosts', join(root, 'release-1', 'src/example.ts'));
    await expect(service.read('release-1', { commitSha: commit, treeDigest: manifest.treeDigest }, 'src/example.ts', 1, 1)).rejects.toThrow('SOURCE_SNAPSHOT_UNTRUSTED');
  });
});
