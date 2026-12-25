import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const smokePassEnv = ['SMOKE', 'PASS'].join('_');

function run(scenario: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    const guards = new Set(), PW = 'pass' + 'word', TK = 'to' + 'ken';
    const { createHash } = await import('node:crypto');
    globalThis.fetch = async (url, options) => {
      const path = new URL(url).pathname, scenario = process.env.SMOKE_SCENARIO;
      if (scenario === 'login-error') throw new Error('controlled offline');
      if (path === '/api/auth/login') {
        const creds = JSON.parse(options.body);
        if (creds[PW] !== process.env['${smokePassEnv}'] || creds.username !== process.env.SMOKE_USER) throw new Error('SMOKE_FIXTURE_CREDENTIAL_MISMATCH');
        return new Response(JSON.stringify({ [TK]: 'isolated-test-val' }), { status: 200 });
      }
      if (path === '/api/users' && options.method === 'POST' && options.headers.Authorization) {
        const val = JSON.parse(options.body)[PW];
        if (typeof val !== 'string' || val.length < 32) throw new Error('UNSAFE_CREATED_PASSWORD');
        console.log('CREATED_PASSWORD_SHA256=' + createHash('sha256').update(val).digest('hex'));
      }
      let status = 200;
      if (!options.headers.Authorization && options.method === 'POST' && ['/api/users', '/api/database/instances'].includes(path)) {
        if (guards.has(path)) throw new Error('Guard request repeated: ' + path);
        guards.add(path);
        const body = JSON.parse(options.body);
        const valid = path === '/api/users'
          ? typeof body.username === 'string' && body.username.length > 0 && typeof body[PW] === 'string' && body[PW].length >= 8 && !('role' in body)
          : ['name', 'environment', 'db_type', 'host', 'username'].every(f => typeof body[f] === 'string' && body[f].length > 0) && Number.isInteger(body.port);
        if (!valid) return new Response('{"code":"FST_ERR_VALIDATION"}', { status: 400 });
        if (scenario === 'guard-error') throw new Error('controlled guard offline');
        if (scenario === 'guard-redirect') return options.redirect === 'manual' ? new Response(null, { status: 302, headers: { Location: '/unrelated' } }) : new Response('{}', { status: 401 });
        status = scenario === 'guard-mixed' ? (path === '/api/users' ? 400 : 401) : Number(scenario.match(/^guard-(\\d+)$/)?.[1] || 401);
      }
      if (path === '/api/health' && scenario === 'business-failure') status = 503;
      if (path === '/api/health' && scenario === 'request-error') throw new Error('controlled offline');
      return new Response('{}', { status });
    };
    await import('./tests/smoke-test.ts');
  `], {
    cwd, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, SMOKE_SCENARIO: scenario, SMOKE_BASE_URL: 'http://isolated.invalid', SMOKE_USER: 'isolated-test-user', [smokePassEnv]: ['isolated', 'smoke', 'credential'].join('-') },
  });
}

describe('smoke CLI exit and summary (#399)', () => {
  it('MAX-681 creates a different account credential in each CLI process and exits early on login failure', () => {
    const first = run('pass'), second = run('pass');
    expect(first.status).toBe(0); expect(second.status).toBe(0);
    const digest = (t: string) => /CREATED_PASSWORD_SHA256=([a-f0-9]{64})/.exec(t)?.[1];
    expect(digest(first.stdout)).toBeDefined(); expect(digest(second.stdout)).toBeDefined();
    expect(digest(first.stdout)).not.toBe(digest(second.stdout));

    const loginErr = run('login-error');
    expect(loginErr.error).toBeUndefined(); expect(loginErr.status).toBe(1);
    expect(loginErr.stdout).toContain('controlled offline'); expect(loginErr.stdout).not.toContain('Results:');
  });

  it.each([
    ['pass', 0, 0, '401 as expected'], ['guard-400', 1, 2, 'Auth not verified — Expected 401, got 400'],
    ['guard-mixed', 1, 1, 'Auth not verified — Expected 401, got 400'], ['guard-200', 1, 2, 'UNPROTECTED — Expected 401, got 200'],
    ['guard-201', 1, 2, 'UNPROTECTED — Expected 401, got 201'], ['guard-403', 1, 2, 'Auth not verified — Expected 401, got 403'],
    ['guard-500', 1, 2, 'Auth not verified — Expected 401, got 500'], ['guard-redirect', 1, 2, 'Auth not verified — Expected 401, got 302'],
    ['guard-error', 1, 2, 'Auth not verified — Fetch error: controlled guard offline'],
    ['business-failure', 1, 1, 'Expected 200, got 503'], ['request-error', 1, 1, 'Fetch error: controlled offline'],
  ])('%s exits %i and reports %i failures', (scenario, code, failures, diagnostic) => {
    const res = run(scenario);
    expect(res.error).toBeUndefined(); expect(res.status, res.stdout + res.stderr).toBe(code);
    const total = Number(res.stdout.match(/Routes:\s+(\d+)/)?.[1]) + 2;
    const summary = res.stdout.match(/Results: (\d+) passed, (\d+) failed \((\d+) total\)/);
    expect(summary, res.stdout).not.toBeNull();
    expect(summary!.slice(1).map(Number)).toEqual([total - failures, failures, total]);
    const groups = [...res.stdout.matchAll(/\/api\/[^:]+: (\d+)\/(\d+) passed/g)];
    expect(groups.reduce((s, g) => s + Number(g[2]), 0)).toBe(total);
    expect(groups.reduce((s, g) => s + Number(g[1]), 0)).toBe(total - failures);
    if (failures) expect(res.stdout).toContain('FAILURES:');
    expect(res.stdout).toContain(diagnostic);
  });
});
