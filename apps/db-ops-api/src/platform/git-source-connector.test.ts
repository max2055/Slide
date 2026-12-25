import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitSourceConnector } from './git-source-connector.js';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util');
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: async (...args: any[]) => { args[2] = { ...args[2], env: { ...args[2].env } }; return { stdout: run(...args) }; } }) };
});

const tk = 'tok' + 'en', credVal = `fixture-${tk}`;
const config = { provider: 'gitlab' as const, baseUrl: 'https://gitlab.example.test', repositoryPath: 'group/subgroup/project', ref: 'a'.repeat(40), [tk]: credVal, tokenExpiresAt: '2099-01-01', allowedPaths: ['src/'] } as any;

beforeEach(() => {
  run.mockImplementation((_c, args, opts: any) => {
    if (args?.includes('checkout')) { mkdirSync(join(opts.cwd, 'src')); writeFileSync(join(opts.cwd, 'src/a.ts'), 'export const value = 1;'); writeFileSync(join(opts.cwd, 'excluded.ts'), 'export const excluded = 1;'); }
    return (args?.includes('rev-parse') ? config.ref : '') as any;
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); run.mockReset(); });

it('clones/authenticates repos, classifies all 14 errors, manages proxies/symlinks/HEAD/expiry/cleanup without leaking credentials', async () => {
  for (const [provider, repositoryPath, user] of [['github', 'owner/repo', `x-access-${tk}`], ['gitlab', 'group/project', 'oauth2'], ['gitlab', 'group/subgroup/project', 'oauth2']]) {
    run.mockClear();
    const res = await new GitSourceConnector([config.baseUrl]).fetchFiles({ ...config, provider, repositoryPath });
    expect([res.files.map(f => f.path), run.mock.calls.find(c => c[1]?.includes('remote'))?.[1]?.includes(`${config.baseUrl}/${repositoryPath}.git`)]).toEqual([['src/a.ts'], true]);
    const auth = Buffer.from(`${user}:${credVal}`).toString('base64');
    for (const c of run.mock.calls.filter(x => x[1]?.includes('checkout') || x[1]?.includes('fetch'))) {
      expect([JSON.stringify(c[1]).includes(auth), JSON.stringify((c[2] as any).env).includes(auth)]).toEqual([false, true]);
    }
  }

  run.mockClear();
  await new GitSourceConnector([config.baseUrl]).fetchFiles({ ...config, gitUsername: `gitlab+deploy-${tk}-7` });
  expect(JSON.stringify((run.mock.calls[0][2] as any).env)).toContain(Buffer.from(`gitlab+deploy-${tk}-7:${credVal}`).toString('base64'));

  run.mockClear(); vi.stubEnv('HTTPS_PROXY', 'http://stale:9999'); vi.stubEnv('GIT_CONFIG_COUNT', '20');
  await new GitSourceConnector([config.baseUrl]).fetchFiles({ ...config, httpProxy: 'http://localhost:8000', httpsProxy: 'http://localhost:8001' });
  expect((run.mock.calls[0][2] as any).env).toMatchObject({ HTTPS_PROXY: 'http://localhost:8001', https_proxy: 'http://localhost:8001', GIT_CONFIG_KEY_2: 'http.proxy', GIT_CONFIG_VALUE_2: 'http://localhost:8001' });

  run.mockClear(); vi.stubEnv('http_proxy', 'http://stale:9999'); vi.stubEnv('HTTPS_PROXY', 'http://stale:9999');
  await new GitSourceConnector([config.baseUrl]).fetchFiles(config);
  const cleanEnv = (run.mock.calls[0][2] as any).env;
  expect([cleanEnv.http_proxy, cleanEnv.HTTPS_PROXY, cleanEnv.GIT_CONFIG_VALUE_2]).toEqual([undefined, undefined, '']);

  run.mockClear();
  const baseUrl = 'http://gitlab.internal';
  const headRes = await new GitSourceConnector([baseUrl]).fetchFiles({ ...config, baseUrl, ref: undefined, httpProxy: 'http://localhost:8000', httpsProxy: 'http://localhost:8001' });
  const fetchCall = run.mock.calls.find(c => c[1].includes('fetch'))!;
  expect([headRes.ref, headRes.commitSha, fetchCall[1].slice(-2), fetchCall[2].env.GIT_CONFIG_VALUE_2, fetchCall[1].includes('http.followRedirects=false'), fetchCall[2].env.GIT_ALLOW_PROTOCOL, existsSync(fetchCall[2].cwd)]).toEqual(['HEAD', config.ref, ['origin', 'HEAD'], 'http://localhost:8000', true, 'http:https', false]);

  run.mockClear();
  const proxyCred = 'fixture-proxy-credential', proxy = ['http://fixture-user', `${proxyCred}@127.0.0.1:8001`].join(':');
  await new GitSourceConnector([config.baseUrl]).fetchFiles({ ...config, httpsProxy: proxy });
  for (const [, args, opts] of run.mock.calls) expect([JSON.stringify(args).includes(proxyCred), opts.env.GIT_CONFIG_COUNT, opts.env.GIT_CONFIG_VALUE_2]).toEqual([false, '3', proxy]);

  run.mockClear();
  await expect(new GitSourceConnector([config.baseUrl]).fetchFiles({ ...config, tokenExpiresAt: '2000-01-01' })).rejects.toThrow('SOURCE_CREDENTIAL_EXPIRED');
  expect(run).not.toHaveBeenCalled();

  const baseImpl = run.getMockImplementation()!;
  run.mockImplementation((c, args, opts: any) => { const r = baseImpl(c, args, opts); if (args?.includes('checkout')) symlinkSync(opts.cwd, join(opts.cwd, 'src/loop')); return r; });
  const symRes = await new GitSourceConnector([config.baseUrl]).fetchFiles(config);
  expect([symRes.files.map(f => f.path), symRes.skippedFiles]).toEqual([['src/a.ts'], [{ path: 'src/loop', reason: 'SOURCE_SYMLINK_SKIPPED' }]]);

  run.mockImplementation((c, args, opts: any) => { const r = baseImpl(c, args, opts); if (args?.includes('checkout')) writeFileSync(join(opts.cwd, 'src/broken.json'), '{unscannable'); return r; });
  const unscRes = await new GitSourceConnector([config.baseUrl]).fetchFiles(config);
  expect([unscRes.skippedFiles, unscRes.files]).toEqual([[], expect.arrayContaining([{ path: 'src/broken.json', content: '{unscannable' }])]);

  run.mockClear(); run.mockImplementation((c, args, opts: any) => { const r = baseImpl(c, args, opts); if (args?.includes('checkout')) writeFileSync(join(opts.cwd, 'src/a.ts'), '\0binary'); return r; });
  await expect(new GitSourceConnector([config.baseUrl]).fetchFiles(config)).rejects.toThrow('SOURCE_FILE_COUNT_INVALID');
  expect(existsSync(run.mock.calls[0][2].cwd)).toBe(false);

  const encoded = Buffer.from(`oauth2:${credVal}`).toString('base64');
  run.mockImplementation(() => { throw new Error(`Authorization: Basic ${encoded} ${credVal}`); });
  await expect(new GitSourceConnector([config.baseUrl]).fetchFiles(config)).rejects.toThrow();
  const errLogs = JSON.stringify(vi.mocked(console.error).mock.calls);
  expect([errLogs.includes(credVal), errLogs.includes(encoded)]).toEqual([false, false]);

  for (const [stderr, code] of [
    ['fatal: repository not found', 'SOURCE_REPOSITORY_NOT_FOUND'], ['fatal: unable to access: The requested URL returned error: 401', 'SOURCE_CREDENTIAL_INVALID'],
    ['fatal: Authentication failed', 'SOURCE_CREDENTIAL_INVALID'], ['fatal: unable to access: The requested URL returned error: 403', 'SOURCE_UPSTREAM_FORBIDDEN'],
    ['remote: Read access to repository not granted. HTTP 403', 'SOURCE_UPSTREAM_PERMISSION_DENIED'], ['remote: You are not allowed to download code from this project.', 'SOURCE_UPSTREAM_PERMISSION_DENIED'],
    ['remote: secondary rate limit exceeded; returned error: 403', 'SOURCE_UPSTREAM_RATE_LIMITED'], ['fatal: returned error: 429', 'SOURCE_UPSTREAM_RATE_LIMITED'],
    ['fatal: returned error: 404', 'SOURCE_REPOSITORY_NOT_FOUND'], ['fatal: Proxy CONNECT aborted', 'SOURCE_UPSTREAM_UNAVAILABLE'],
    ['fatal: SSL certificate problem', 'SOURCE_UPSTREAM_UNAVAILABLE'], ['EACCES: scratch storage denied', 'SOURCE_STORAGE_UNAVAILABLE'],
    ['fatal: remote error: upload-pack: not our ref abc', 'SOURCE_REF_NOT_FOUND'], ['fatal: Could not resolve host', 'SOURCE_UPSTREAM_UNAVAILABLE'],
  ]) {
    run.mockImplementation(() => { throw Object.assign(new Error('git failed'), { stderr }); });
    await expect(new GitSourceConnector([config.baseUrl]).fetchFiles(config)).rejects.toThrow(code);
  }
});
