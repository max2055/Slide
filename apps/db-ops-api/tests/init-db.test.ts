import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const dbPwdEnv = ['DB', 'PASSWORD'].join('_');

function run(scenario: string, baseline = false) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url), scenario = process.env.INIT_DB_SCENARIO;
    const trace = e => console.log('[fixture]' + e);
    process.on('unhandledRejection', e => { console.error('UNHANDLED', e.message); process.exitCode = 99; });
    require('mysql2/promise').createConnection = async () => {
      trace('connect');
      if (scenario === 'connect-fail') throw Object.assign(new Error('controlled connect failure'), { code: 'ECONNREFUSED' });
      if (scenario === 'access-denied') throw Object.assign(new Error('controlled access failure'), { code: 'ER_ACCESS_DENIED_ERROR' });
      return {
        query: async sql => { trace(sql); if (scenario === 'query-fail') throw new Error('controlled query failure'); return [[{ Tables_in_isolated: 'controlled_table' }]]; },
        end: async () => { trace('end-start'); await new Promise(r => setTimeout(r, 25)); if (scenario.includes('cleanup-fail')) throw new Error('controlled cleanup failure'); trace('end-complete'); },
      };
    };
    const { MigrationRunner } = await import('./src/migrations/runner.ts');
    MigrationRunner.prototype.run = async () => { trace('run'); if (scenario.startsWith('migration-fail')) throw new Error('controlled migration failure'); };
    MigrationRunner.prototype.baseline = async (actor, reason) => { trace('baseline:' + actor + ':' + reason); };
    if (${baseline}) process.argv.push('--baseline');
    await import('./init-db.ts');
  `], {
    cwd, encoding: 'utf8', timeout: 15_000,
    env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: '/dev/null', INIT_DB_SCENARIO: scenario, DB_HOST: 'isolated.invalid', DB_PORT: '3306', DB_USER: 'isolated', [dbPwdEnv]: '', DB_NAME: 'isolated', MIGRATION_ACTOR: 'controlled-actor', MIGRATION_REASON: 'controlled-reason' },
  });
  expect(result.error).toBeUndefined(); expect(result.signal).toBeNull(); expect(result.stderr).not.toContain('UNHANDLED');
  return { ...result, trace: result.stdout.split('\n').filter(l => l.startsWith('[fixture]')).map(l => l.slice(9)) };
}

describe('init-db CLI cleanup and exit (#468)', () => {
  it.each(['query-fail', 'migration-fail'])('awaits connection cleanup after %s and exits 1', scenario => {
    const r = run(scenario);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain(`controlled ${scenario === 'query-fail' ? 'query' : 'migration'} failure`);
    expect(r.trace.slice(-2)).toEqual(['end-start', 'end-complete']);
    expect(r.trace.filter(e => e === 'end-start')).toHaveLength(1);
    expect(r.stdout).not.toContain('数据库初始化完成');
  });

  it.each([['connect-fail', '无法连接到 MySQL 服务器'], ['access-denied', '请检查用户名和密码']])('exits 1 without attempting cleanup for %s', (scenario, diagnostic) => {
    const r = run(scenario);
    expect(r.status).toBe(1); expect(r.trace).toEqual(['connect']);
    expect(r.stderr).toContain(diagnostic); expect(r.stderr).toContain('数据库初始化失败');
  });

  it('reports cleanup failures separately and exits 1 without unhandled rejections', () => {
    const both = run('migration-fail-cleanup-fail');
    expect(both.status).toBe(1); expect(both.trace.slice(-2)).toEqual(['run', 'end-start']);
    expect(both.stderr).toContain('数据库初始化失败: controlled migration failure');
    expect(both.stderr).toContain('数据库连接关闭失败: controlled cleanup failure');
    expect(both.stderr.indexOf('controlled migration failure')).toBeLessThan(both.stderr.indexOf('controlled cleanup failure'));

    const onlyCleanup = run('cleanup-fail');
    expect(onlyCleanup.status).toBe(1); expect(onlyCleanup.stdout).toContain('数据库初始化完成');
    expect(onlyCleanup.stderr).toContain('数据库连接关闭失败: controlled cleanup failure');
    expect(onlyCleanup.stderr).not.toContain('数据库初始化失败');
  });

  it.each([false, true])('keeps successful initialization and baseline=%s unchanged', baseline => {
    const r = run('success', baseline);
    expect(r.status, r.stdout + r.stderr).toBe(0); expect(r.stderr).toBe('');
    expect(r.trace).toEqual(['connect', 'CREATE DATABASE IF NOT EXISTS `isolated` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci', 'USE `isolated`', baseline ? 'baseline:controlled-actor:controlled-reason' : 'run', 'SHOW TABLES FROM `isolated`', 'end-start', 'end-complete']);
    expect(r.stdout).toContain('controlled_table'); expect(r.stdout).toContain('数据库初始化完成'); expect(r.stdout).toContain('受控 bootstrap 流程');
  });
});
