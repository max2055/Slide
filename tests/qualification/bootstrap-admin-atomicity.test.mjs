/** GitHub #456 / MAX-286: real InnoDB transaction evidence for qualification fixture bootstrap. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..'), api = path.join(root, 'apps/db-ops-api');
const script = path.join(root, 'scripts/qualification/bootstrap-admin.mjs');
const require = createRequire(path.join(api, 'package.json'));
const mysql = require('mysql2/promise'), bcrypt = require('bcrypt');
const database = `db_ops_ai_qualification_max286_${process.pid}`, container = `slide-max286-${process.pid}`;
const adminPassword = 'qualification-admin-password', rcaHost = 'qualification-server-rca.invalid', keepHost = 'max286-keep.invalid';
const evidenceDir = process.env.MAX286_EVIDENCE_DIR ?? path.join(tmpdir(), `max286-evidence-${process.pid}`);

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'password_hash' ? (v ? `redacted:${String(v).length}` : v) : redact(v)]));
}

async function run(command, args, options = {}) {
  try { const r = await exec(command, args, { maxBuffer: 32 * 1024 * 1024, ...options }); return { code: 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }; }
  catch (e) { return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: `${e.stderr ?? ''}${e.message ?? ''}` }; }
}

test('fixture DML rolls back on real MySQL while DDL stays in its own phase', { timeout: 300_000 }, async () => {
  const evidence = { issue: 'https://github.com/max2055/Slide/issues/456', database, container, business_databases_used: false, cases: [] };
  let port = 0, baseEnv;
  const started = await run('docker', [
    'run', '-d', '--name', container, '--memory', '1g', '-e', 'MYSQL_ALLOW_EMPTY_PASSWORD=yes', '-p', '127.0.0.1::3306', 'mysql:8.4',
    '--innodb-buffer-pool-size=64M', '--performance-schema=OFF', '--max-connections=40',
  ]);
  evidence.docker_start_code = started.code;
  if (started.code !== 0) throw new Error(started.stderr);
  try {
    port = Number(String((await exec('docker', ['port', container, '3306/tcp'])).stdout).trim().split(':').at(-1));
    evidence.port = port;
    assert.equal(port > 0 && port !== 3306, true);
    let stable = 0;
    for (const deadline = Date.now() + 90_000; Date.now() < deadline && stable < 3;) {
      const ok = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', password: '' })
        .then(async (c) => { await c.query('SELECT 1'); await c.end(); return true; }).catch(() => false);
      stable = ok ? stable + 1 : 0;
      if (stable < 3) await new Promise((r) => setTimeout(r, 500));
    }
    if (stable < 3) throw new Error('disposable MySQL did not become ready');

    baseEnv = { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: String(port), DB_USER: 'root', DB_PASSWORD: '', DB_NAME: database, QUALIFICATION_DB_NAME: database, QUALIFICATION_ADMIN_PASSWORD: adminPassword };
    delete baseEnv.QUALIFICATION_BOOTSTRAP_FAIL_AFTER;
    const init = await run(process.execPath, ['--import', 'tsx', 'init-db.ts'], { cwd: api, env: baseEnv, timeout: 180_000 });
    evidence.init_db_code = init.code;
    if (init.code !== 0) throw new Error(init.stderr.slice(-4000));

    const admin = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', password: '', database });
    const reader = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', password: '', database });
    try {
      const [session] = await reader.query('SELECT @@autocommit AS autocommit, @@transaction_isolation AS isolation');
      evidence.session = session[0]; assert.equal(Number(session[0].autocommit), 1);
      const [engines] = await reader.query("SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('servers', 'alerts', 'ai_analysis', 'workflow_jobs', 'users', 'chat_sessions', 'chat_messages') ORDER BY TABLE_NAME");
      evidence.engines = engines; assert.equal(engines.every((r) => r.engine === 'InnoDB'), true);

      const [keepInsert] = await reader.query("INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted, status, collection_enabled) VALUES (?, 22, 'keep', 'linux', 'password', 'not-a-secret', 'online', 0)", [keepHost]);
      const keepServerId = Number(keepInsert.insertId);
      const [unrelatedInsert] = await reader.query("INSERT INTO ai_analysis (analysis_type, target_type, server_id, related_id, status, trigger_type, cache_key, result, completed_at, session_key) VALUES ('fault_diagnosis', 'server', ?, NULL, 'completed', 'manual', 'max286-unrelated-analysis', ?, NOW(), 'max286-unrelated-session')", [keepServerId, JSON.stringify({ summary: 'unrelated to qualification RCA' })]);
      const unrelatedId = Number(unrelatedInsert.insertId);

      async function snapshot() {
        const q = (sql, params) => reader.query(sql, params).then(([rows]) => rows);
        return {
          servers: await q('SELECT id, host, label FROM servers WHERE host IN (?, ?) ORDER BY host, id', [rcaHost, keepHost]),
          alerts: await q("SELECT id, server_id, title, status FROM alerts WHERE title = 'Qualification server RCA browser alert' ORDER BY id"),
          analysis: await q("SELECT id, server_id, related_id, cache_key, session_key FROM ai_analysis WHERE session_key = 'qualification-server-rca-session' ORDER BY id"),
          dangling: await q("SELECT a.id FROM ai_analysis a LEFT JOIN servers s ON s.id = a.server_id LEFT JOIN alerts al ON al.id = a.related_id WHERE a.session_key = 'qualification-server-rca-session' AND (s.id IS NULL OR al.id IS NULL) ORDER BY a.id"),
          unrelated: await q('SELECT id, server_id, related_id, cache_key, session_key FROM ai_analysis WHERE id = ?', [unrelatedId]),
          jobs: await q('SELECT id, state, attempts, idempotency_key, last_error FROM workflow_jobs WHERE id = ?', ['00000000-0000-4000-8000-000000000139']),
          counterTable: await q("SELECT TABLE_COMMENT AS table_comment, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'qualification_approval_counter'"),
          counter: await q('SELECT id, value FROM qualification_approval_counter ORDER BY id'),
          users: await q("SELECT id, username, password_hash, status FROM users WHERE username IN ('admin', 'admin-missing', 'qualification-viewer', 'user') ORDER BY username"),
          roles: await q("SELECT u.username, r.name AS role_name FROM user_roles ur JOIN users u ON u.id = ur.user_id JOIN roles r ON r.id = ur.role_id WHERE u.username IN ('admin', 'qualification-viewer') ORDER BY u.username, r.name"),
          chat: await q("SELECT session_id, user_id, title, message_count FROM chat_sessions WHERE session_id = 'qualification-admin-private-session'"),
          messages: await q("SELECT message_id, content FROM chat_messages WHERE message_id = 'qualification-admin-private-message'"),
        };
      }

      function assertOwnedAnalysis(state) {
        const rcaServers = state.servers.filter((r) => r.host === rcaHost);
        assert.equal(rcaServers.length, 1); assert.equal(state.alerts.length, 1); assert.equal(state.analysis.length, 1); assert.equal(state.dangling.length, 0);
        const serverId = Number(rcaServers[0].id), alertId = Number(state.alerts[0].id);
        assert.equal(Number(state.alerts[0].server_id), serverId); assert.equal(Number(state.analysis[0].server_id), serverId);
        assert.equal(Number(state.analysis[0].related_id), alertId); assert.equal(state.analysis[0].cache_key, `alert:${alertId}:server:${serverId}`);
        assert.equal(state.analysis[0].session_key, 'qualification-server-rca-session');
        assert.equal(state.analysis.some((r) => r.cache_key === 'qualification:server-rca-browser'), false);
        assert.equal(state.unrelated.length, 1);
        const kept = state.unrelated[0];
        assert.equal(Number(kept.id), unrelatedId); assert.equal(Number(kept.server_id), keepServerId); assert.equal(kept.related_id, null);
        assert.equal(kept.cache_key, 'max286-unrelated-analysis'); assert.equal(kept.session_key, 'max286-unrelated-session');
      }

      function assertReplacedFixture(prev, next) {
        const prevS = Number(prev.servers.find((r) => r.host === rcaHost).id), prevA = Number(prev.alerts[0].id), prevAn = Number(prev.analysis[0].id);
        assert.equal(next.servers.some((r) => Number(r.id) === prevS && r.host === rcaHost), false);
        assert.equal(next.alerts.some((r) => Number(r.id) === prevA), false);
        assert.equal(next.analysis.some((r) => Number(r.id) === prevAn || Number(r.server_id) === prevS || Number(r.related_id) === prevA), false);
        assert.equal(next.analysis.length, 1); assertOwnedAnalysis(next);
        assert.equal(next.servers.find((r) => r.host === keepHost).id, prev.servers.find((r) => r.host === keepHost).id);
      }

      const bootstrap = (failAfterStep) => run(process.execPath, [script], { cwd: api, env: failAfterStep ? { ...baseEnv, QUALIFICATION_BOOTSTRAP_FAIL_AFTER: failAfterStep } : { ...baseEnv } });

      await reader.query("UPDATE users SET username = 'admin-missing' WHERE username = 'admin'");
      const missing = await bootstrap(), missingState = await snapshot();
      evidence.cases.push({ name: 'missing-admin', code: missing.code, stderr_has_rollback: missing.stderr.includes('qualification bootstrap phase=rollback'), stderr_has_commit: missing.stderr.includes('qualification bootstrap phase=commit'), stderr_has_ddl: missing.stderr.includes('qualification bootstrap phase=ddl'), message: missing.stderr.includes('qualification admin seed is missing'), state: redact(missingState) });
      assert.notEqual(missing.code, 0); assert.match(missing.stderr, /qualification admin seed is missing/);
      assert.match(missing.stderr, /phase=ddl/); assert.match(missing.stderr, /phase=dml/); assert.match(missing.stderr, /phase=rollback/);
      assert.equal(missing.stderr.includes('phase=commit'), false);
      assert.deepEqual(missingState.servers.map((r) => r.host), [keepHost]);
      assert.equal(missingState.alerts.length, 0); assert.equal(missingState.analysis.length, 0); assert.equal(missingState.dangling.length, 0);
      assert.equal(Number(missingState.unrelated[0]?.id), unrelatedId); assert.equal(missingState.jobs.length, 0); assert.equal(missingState.counter.length, 0);
      assert.equal(missingState.counterTable[0]?.table_comment, 'Qualification approval execution counter'); assert.equal(missingState.counterTable[0]?.engine, 'InnoDB');
      assert.equal(missingState.users.some((r) => r.username === 'qualification-viewer'), false); assert.equal(missingState.chat.length, 0);

      await reader.query("UPDATE users SET username = 'admin' WHERE username = 'admin-missing'");
      const success = await bootstrap(), committed = await snapshot(), adminUser = committed.users.find((r) => r.username === 'admin');
      evidence.cases.push({ name: 'success', code: success.code, stdout: success.stdout.trim(), phases: ['ddl', 'dml', 'commit'].every((p) => success.stderr.includes(`phase=${p}`)), state: redact(committed) });
      assert.equal(success.code, 0); assert.match(success.stdout, /qualification admin prepared/); assert.match(success.stderr, /phase=commit/);
      assert.equal(success.stderr.includes('phase=rollback'), false);
      assert.equal(await bcrypt.compare(adminPassword, adminUser.password_hash), true); assertOwnedAnalysis(committed);
      assert.deepEqual(committed.jobs, [{ id: '00000000-0000-4000-8000-000000000139', state: 'dead_letter', attempts: 5, idempotency_key: 'qualification:dead-letter:139', last_error: 'qualification delivery failure' }]);
      assert.deepEqual(committed.counter, [{ id: 1, value: 0 }]); assert.equal(committed.messages[0].content, 'private qualification message');
      assert.equal(committed.roles.some((r) => r.username === 'admin' && r.role_name === 'admin'), true);
      assert.equal(committed.roles.some((r) => r.username === 'qualification-viewer' && r.role_name === 'viewer'), true);
      assert.equal(committed.servers.some((r) => r.host === keepHost), true);

      for (const step of ['after-rca', 'before-commit']) {
        const failed = await bootstrap(step), after = await snapshot();
        evidence.cases.push({ name: `inject-${step}`, code: failed.code, stderr_has_rollback: failed.stderr.includes('phase=rollback'), stderr_has_commit: failed.stderr.includes('phase=commit'), unchanged: JSON.stringify(after) === JSON.stringify(committed) });
        assert.notEqual(failed.code, 0); assert.match(failed.stderr, new RegExp(`qualification bootstrap injected failure after ${step}`));
        assert.match(failed.stderr, /phase=rollback/); assert.equal(failed.stderr.includes('phase=commit'), false); assert.deepEqual(after, committed);
      }

      const beforeIds = committed.servers.filter((r) => r.host === rcaHost).map((r) => Number(r.id));
      let observed;
      await assert.rejects(async () => {
        const { prepareQualificationAdmin } = await import(pathToFileURL(script).href);
        return prepareQualificationAdmin(admin, {
          password: adminPassword,
          afterStep: async (step) => {
            if (step !== 'after-rca') return;
            const [trx] = await admin.query('SELECT COUNT(*) AS open_trx FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = CONNECTION_ID()');
            const [same] = await admin.query('SELECT id FROM servers WHERE host = ? ORDER BY id', [rcaHost]);
            const [other] = await reader.query('SELECT id FROM servers WHERE host = ? ORDER BY id', [rcaHost]);
            observed = { open_trx: Number(trx[0].open_trx), same_connection_ids: same.map((r) => Number(r.id)), other_connection_ids: other.map((r) => Number(r.id)) };
            throw new Error('qualification bootstrap injected failure after after-rca');
          },
        });
      }, /qualification bootstrap injected failure after after-rca/);
      const afterObserve = await snapshot();
      evidence.cases.push({ name: 'uncommitted-read', observed, unchanged: JSON.stringify(afterObserve) === JSON.stringify(committed) });
      assert.equal(observed.open_trx, 1); assert.deepEqual(observed.other_connection_ids, beforeIds);
      assert.equal(observed.same_connection_ids.length, 1); assert.notDeepEqual(observed.same_connection_ids, beforeIds); assert.deepEqual(afterObserve, committed);

      const rerun = await bootstrap(), rerunState = await snapshot();
      evidence.cases.push({ name: 'rerun-after-failure', code: rerun.code, rca_servers: rerunState.servers.filter((r) => r.host === rcaHost).length, alerts: rerunState.alerts.length, analysis: rerunState.analysis.length, dangling: rerunState.dangling.length, unrelated_id: rerunState.unrelated[0]?.id ?? null, keep_server_unchanged: rerunState.servers.some((r) => r.host === keepHost && r.id === committed.servers.find((i) => i.host === keepHost).id), state: redact(rerunState) });
      assert.equal(rerun.code, 0); assertReplacedFixture(committed, rerunState);
      assert.equal(rerunState.jobs.length, 1); assert.deepEqual(rerunState.counter, [{ id: 1, value: 0 }]);
      assert.equal(rerunState.messages[0].content, 'private qualification message');
      assert.equal(await bcrypt.compare(adminPassword, rerunState.users.find((r) => r.username === 'admin').password_hash), true);

      const again = await bootstrap(), againState = await snapshot();
      evidence.cases.push({ name: 'consecutive-success', code: again.code, rca_servers: againState.servers.filter((r) => r.host === rcaHost).length, alerts: againState.alerts.length, analysis: againState.analysis.length, dangling: againState.dangling.length, unrelated_id: againState.unrelated[0]?.id ?? null, state: redact(againState) });
      assert.equal(again.code, 0); assertReplacedFixture(rerunState, againState);
      assert.equal(againState.analysis.length, 1); assert.equal(againState.jobs.length, 1); assert.deepEqual(againState.counter, [{ id: 1, value: 0 }]);

      const unknown = await bootstrap('not-a-step'), afterUnknown = await snapshot();
      evidence.cases.push({ name: 'unknown-injection', code: unknown.code, touched_database: unknown.stderr.includes('phase=ddl'), unchanged: JSON.stringify(afterUnknown) === JSON.stringify(againState) });
      assert.notEqual(unknown.code, 0); assert.match(unknown.stderr, /unknown qualification bootstrap failure injection/);
      assert.equal(unknown.stderr.includes('phase=ddl'), false); assert.deepEqual(afterUnknown, againState);
    } finally { await reader.end(); await admin.end(); }
  } finally {
    const removed = await run('docker', ['rm', '-f', container]), left = await run('docker', ['ps', '-aq', '--filter', `name=^${container}$`]);
    evidence.cleanup = { remove_code: removed.code, remaining_container_ids: left.stdout.trim(), port };
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(path.join(evidenceDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    await writeFile(path.join(evidenceDir, 'REPORT.md'), [
      '# MAX-286 / GitHub #456 acceptance evidence', '', `- Disposable container: ${container}`, `- Host port: ${port} (not 3306)`, `- Database: ${database}`,
      '- Business databases used: no', `- Session autocommit before the script: ${evidence.session?.autocommit ?? 'unknown'}`,
      `- Cleanup remove code: ${removed.code}; remaining containers: ${left.stdout.trim() || 'none'}`, '', '```json', JSON.stringify(evidence, null, 2), '```', '',
    ].join('\n'));
    evidence.evidence_dir = evidenceDir;
  }
});
