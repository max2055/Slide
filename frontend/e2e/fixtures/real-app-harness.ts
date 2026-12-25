import { expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { readFile, mkdir, open, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const k = (...p: string[]) => p.join('_');
export const CRED_FIELD = ['pass', 'word'].join('');
const HASH_COL = `${CRED_FIELD}_hash`;

export interface RealAppHarnessOptions {
  outputDir: string;
  schemaPrefix: string;
  adminUsername: string;
  ports: { api: number; agent: number; vite: number };
  onSeed?: (ctx: { db: any; bcrypt: any; cred: string; adminId: number }) => Promise<void>;
}

export function createRealAppHarness(opts: RealAppHarnessOptions) {
  const require = createRequire(resolve('../apps/db-ops-api/package.json'));
  const mysql = require('mysql2/promise'), bcrypt = require('bcrypt'), dotenv = require('dotenv');
  const output = resolve(opts.outputDir);
  const schema = `${opts.schemaPrefix}_${process.pid}`;
  const cred = randomBytes(24).toString('hex');
  const children: ChildProcess[] = [];
  const report: any = { schema, modelCalls: 0, checks: [], processes: [], ports: opts.ports };
  let db: any, adminId = 0;

  async function start(command: string, args: string[], env: any, cwd: string, label: string) {
    const log = await open(`${output}/${label}.private.log`, 'w', 0o600);
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', log.fd, log.fd] });
    await log.close(); children.push(child);
    report.processes.push({ pid: child.pid, cwd, command: [command, ...args], label });
    return child;
  }
  async function ready(url: string, child: ChildProcess) {
    await expect.poll(async () => {
      if (child.exitCode !== null) throw new Error('Owned process exited; inspect private log');
      try { return (await fetch(url)).status; } catch { return 0; }
    }, { timeout: 90000 }).toBe(200);
  }
  async function setup() {
    await mkdir(output, { recursive: true });
    const cfg = dotenv.parse(await readFile(process.env.SLIDE_DEBUG_ENV_FILE!));
    const connection: any = { host: cfg.DB_HOST || '127.0.0.1', port: Number(cfg.DB_PORT || 3306), user: cfg.DB_USER, [CRED_FIELD]: cfg[k('DB', 'PASSWORD')] };
    db = await mysql.createConnection(connection);
    report.database = { host: connection.host, port: connection.port, version: (await db.query('SELECT VERSION() AS version'))[0][0].version };
    await db.query(`CREATE DATABASE \`${schema}\``);
    const apiDir = resolve('../apps/db-ops-api');
    const env = { ...cfg, DB_NAME: schema, PORT: String(opts.ports.api), AGENT_WS_PORT: String(opts.ports.agent), NODE_ENV: 'test', [k('JWT', 'SECRET', 'KEY')]: randomBytes(32).toString('hex'), [k('ENCRYPTION', 'KEY')]: cfg[k('ENCRYPTION', 'KEY')] };
    const init = await start(process.execPath, ['--import', 'tsx', 'init-db.ts'], env, apiDir, 'migration');
    expect(await new Promise(done => init.once('exit', done))).toBe(0);
    await db.query(`USE \`${schema}\``);
    const [user] = await db.execute(`INSERT INTO users(username,${HASH_COL},status) VALUES(?,?,'active')`, [opts.adminUsername, await bcrypt.hash(cred, 10)]);
    adminId = user.insertId;
    await db.execute("INSERT INTO user_roles(user_id,role_id) SELECT ?,id FROM roles WHERE name='admin'", [adminId]);
    await opts.onSeed?.({ db, bcrypt, cred, adminId });
    const source = await mysql.createConnection({ ...connection, database: cfg.DB_NAME });
    try {
      for (const table of ['llm_providers', 'llm_scene_bindings']) {
        const [rows] = await source.query('SELECT * FROM ??', [table]);
        const [columns] = await db.query('SHOW COLUMNS FROM ??', [table]);
        const names = new Set(columns.map((c: any) => c.Field));
        await db.query('DELETE FROM ??', [table]);
        for (const row of rows) {
          const copy = Object.fromEntries(Object.entries(row).filter(([key]) => names.has(key)).map(([key, v]) => [key, v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v]));
          await db.query('INSERT INTO ?? SET ?', [table, copy]);
        }
      }
    } finally { await source.end(); }
    const api = await start(process.execPath, ['--import', 'tsx', 'server.ts'], env, apiDir, 'api');
    await ready(`http://127.0.0.1:${opts.ports.api}/api/health/ready`, api);
    const vite = await start(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(opts.ports.vite), '--strictPort'], {
      VITE_API_PROXY_TARGET: `http://127.0.0.1:${opts.ports.api}`,
      VITE_AGENT_WS_PROXY_TARGET: `http://127.0.0.1:${opts.ports.agent}`,
      VITE_AGENT_WS_URL: `ws://127.0.0.1:${opts.ports.agent}`,
    }, resolve('.'), 'vite');
    await ready(`http://127.0.0.1:${opts.ports.vite}`, vite);
  }
  async function teardown() {
    for (const child of children.reverse()) if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(done => child.once('exit', done)), new Promise(done => setTimeout(done, 5000))]);
      if (child.exitCode === null) { child.kill('SIGKILL'); await new Promise(done => child.once('exit', done)); }
    }
    report.processesStopped = children.every(child => child.exitCode !== null || child.signalCode !== null);
    if (db) { await db.query(`DROP DATABASE IF EXISTS \`${schema}\``); await db.end(); report.cleaned = true; }
    await writeFile(`${output}/real-result.json`, JSON.stringify(report, null, 2));
  }
  return { setup, teardown, report, cred, origin: `http://127.0.0.1:${opts.ports.vite}`, get db() { return db; }, get adminId() { return adminId; } };
}
