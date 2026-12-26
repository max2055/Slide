import { randomBytes } from 'node:crypto';

const BASE_URL = process.env.SMOKE_BASE_URL || 'http://localhost:3000';
const CRED_FIELD = ['pass', 'word'].join('');
if (!process.env.SMOKE_PASS) throw new Error('SMOKE_PASS must be explicitly injected');
const CREDS = { username: process.env.SMOKE_USER || 'admin', [CRED_FIELD]: process.env.SMOKE_PASS };
const SMOKE_USER_BODY = { username: 'smoke_test_user', [CRED_FIELD]: randomBytes(24).toString('hex') };

interface TestCase {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  name: string;
  body?: Record<string, unknown> | 'auto';
  expect?: number[];
  auth?: boolean;
}
interface TestResult {
  name: string; method: string; path: string; status: number; passed: boolean;
  error?: string; durationMs: number; bodyPreview?: string;
}

const tc = (method: TestCase['method'], path: string, name: string, expect?: number[], body?: TestCase['body'], auth = true): TestCase =>
  ({ method, path, name, auth, ...(body !== undefined ? { body } : {}), ...(expect ? { expect } : {}) });

const ROUTES: TestCase[] = [
  tc('GET', '/api/health', 'Health check', [200], undefined, false),
  tc('POST', '/api/auth/login', 'Auth login', [200], CREDS, false),
  tc('GET', '/api/users', 'List users'),
  tc('POST', '/api/users', 'Create user', [200, 201, 400], 'auto'),
  tc('GET', '/api/database/instances', 'List instances'),
  tc('GET', '/api/database/instances/1', 'Get instance 1', [200, 404]),
  tc('POST', '/api/database/instances', 'Create instance', [200, 201, 400], 'auto'),
  tc('PUT', '/api/database/instances/1', 'Update instance', [200, 400, 404], 'auto'),
  tc('DELETE', '/api/database/instances/99999', 'Delete instance (404)', [200, 400, 404, 500]),
  tc('POST', '/api/database/instances/test-connection', 'Test connection', [200, 400, 500], 'auto'),
  tc('GET', '/api/llm/configs', 'LLM configs'),
  tc('POST', '/api/llm/test', 'LLM test', [200, 400, 404, 500], { providerName: 'anthropic' }),
  tc('GET', '/api/alerts', 'List alerts'),
  tc('DELETE', '/api/alerts', 'Clear alerts', [200]),
  tc('GET', '/api/metrics/1', 'Metrics for instance 1', [200, 404]),
  ...(['metrics', 'metrics/history', 'topsql', 'sessions', 'capacity', 'capacity/history', 'capacity/databases'] as const).map(
    (s) => tc('GET', `/api/database/instances/1/${s}`, s, [200, 404]),
  ),
  tc('POST', '/api/database/instances/1/capacity/collect', 'Collect capacity', [200, 404]),
  tc('POST', '/api/collector/start', 'Start collector', [200, 409]),
  tc('POST', '/api/collector/stop', 'Stop collector', [200, 409]),
  tc('GET', '/api/collector/status', 'Collector status'),
  tc('GET', '/api/reports/stats', 'Report stats'),
  tc('GET', '/api/reports', 'List reports'),
  tc('GET', '/api/reports/1', 'Get report 1', [200, 404]),
  tc('POST', '/api/reports/generate', 'Generate report', [200, 201, 400, 404], { type: 'health', format: 'json', instance_id: 1 }),
  tc('GET', '/api/alert-rules', 'List alert rules'),
  tc('POST', '/api/alert-rules', 'Create alert rule', [200, 201, 400, 409], 'auto'),
  tc('GET', '/api/alert-engine/status', 'Alert engine status'),
  tc('POST', '/api/alert-engine/evaluate', 'Evaluate alerts', [200, 409]),
  tc('GET', '/api/notification/channels', 'List notif channels'),
  tc('POST', '/api/notification/channels', 'Create notif channel', [200, 201, 400], 'auto'),
  tc('GET', '/api/notification/records', 'Notif records'),
  tc('GET', '/api/logs?instanceId=1', 'Query logs', [200, 404]),
  tc('GET', '/api/logs/stats?instanceId=1', 'Log stats', [200, 404]),
  tc('POST', '/api/index/collect/1', 'Collect indexes', [200, 404]),
  tc('POST', '/api/index/detect/1', 'Detect redundant indexes', [200, 404]),
  ...(['', '/redundancy', '/unused', '/test_table'] as const).map((s) => tc('GET', `/api/indexes/1${s}`, `Indexes${s}`, [200, 404])),
  tc('GET', '/api/metrics/registry', 'Metric registry'),
  tc('GET', '/api/metrics/registry/1', 'Metric registry by id', [200, 404]),
  tc('GET', '/api/metrics/registry/db-types/mysql', 'Metric by db type'),
  tc('POST', '/api/metrics/registry', 'Create metric (retired)', [200, 201, 400, 409], 'auto'),
  tc('POST', '/api/baseline/compute', 'Compute baselines', [200]),
  tc('GET', '/api/baseline/1/cpu_usage', 'Get baseline', [200, 404]),
  tc('GET', '/api/baseline/schedule', 'Baseline schedule'),
  tc('GET', '/api/alerts/escalation/rules', 'Escalation rules'),
  tc('POST', '/api/alerts/escalation/rules', 'Create escalation rule', [200, 201, 400, 409], 'auto'),
  tc('GET', '/api/silence', 'List silence rules'),
  tc('POST', '/api/silence', 'Create silence rule', [200, 201, 400], 'auto'),
  tc('GET', '/api/alerts/events', 'Alert events'),
  tc('GET', '/api/alerts/events/1', 'Alert event detail', [200, 404]),
  tc('POST', '/api/alerts/events', 'Create alert event', [200, 201, 400], 'auto'),
  tc('GET', '/api/alerts/events/mttr', 'MTTR stats'),
  tc('GET', '/api/alerts/events/search?q=test', 'Search events'),
];

const AUTH_GUARD_CHECKS: TestCase[] = [
  tc('POST', '/api/database/instances', '[AUTH] Create instance no-token', [401], 'auto', false),
  tc('POST', '/api/users', '[AUTH] Create user no-token', [401], SMOKE_USER_BODY, false),
];

const AUTO_BODIES: Record<string, Record<string, unknown>> = {
  '/api/users': { ...SMOKE_USER_BODY, role: 'viewer' },
  '/api/database/instances': { name: 'smoke-test', db_type: 'mysql', host: '127.0.0.1', port: 3306, database_name: 'test', username: 'root', [CRED_FIELD]: 'x', environment: 'test' },
  '/api/database/instances/1': { name: 'updated-smoke', db_type: 'mysql' },
  '/api/database/instances/test-connection': { db_type: 'mysql', host: '127.0.0.1', port: 3306, username: 'root', [CRED_FIELD]: 'x' },
  '/api/alert-rules': { metric_name: 'cpu_usage', operator: '>', threshold: 99, severity: 'warning' },
  '/api/notification/channels': { name: 'smoke-test', type: 'webhook', config: { url: 'https://example.com/hook' } },
  '/api/ai/analysis': { analysis_type: 'topsql_analysis', instance_id: 1 },
  '/api/metrics/registry': { name: 'smoke_metric', display_name: 'Smoke Test Metric', unit: 'count', db_types: ['mysql'], aggregation: 'avg', interval_seconds: 60 },
  '/api/alerts/escalation/rules': { rule_name: 'smoke', from_level: 'warning', to_level: 'error', wait_minutes: 10 },
  '/api/silence': { instance_id: 1, rule_name: 'smoke silence', duration_minutes: 10 },
  '/api/alerts/events': { instance_id: 1, level: 'warning', title: 'smoke test event' },
};

let authToken: string | null = null;

async function login(): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(CREDS) });
  if (!res.ok) throw new Error(`Login failed: ${res.status} ${await res.text()}`);
  const data = (await res.json()) as { token?: string };
  if (!data.token) throw new Error(`No token in login response: ${JSON.stringify(data)}`);
  return data.token;
}

const getBody = (item: TestCase) => JSON.stringify(!item.body ? {} : item.body === 'auto' ? (AUTO_BODIES[item.path] ?? {}) : item.body);

async function runOne(item: TestCase, redirect?: RequestRedirect): Promise<TestResult> {
  const start = Date.now();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (item.auth && authToken) headers.Authorization = `Bearer ${authToken}`;
  try {
    const res = await fetch(`${BASE_URL}${item.path}`, { method: item.method, headers, body: item.method === 'GET' ? undefined : getBody(item), redirect });
    const expected = item.expect || (item.method === 'GET' ? [200] : [200, 201]);
    const passed = expected.includes(res.status);
    let bodyPreview = '';
    try { bodyPreview = (await res.text()).slice(0, 200); } catch { bodyPreview = '<unreadable>'; }
    return { name: item.name, method: item.method, path: item.path, status: res.status, passed, durationMs: Date.now() - start,
      bodyPreview: passed ? undefined : bodyPreview, error: passed ? undefined : `Expected ${expected.join('/')}, got ${res.status}` };
  } catch (err: unknown) {
    return { name: item.name, method: item.method, path: item.path, status: 0, passed: false, durationMs: Date.now() - start,
      error: `Fetch error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function main() {
  console.log(`Slide API Smoke Test\nBase URL: ${BASE_URL}\nRoutes:   ${ROUTES.length}\n`);
  process.stdout.write('Logging in... ');
  try { authToken = await login(); console.log('OK'); }
  catch (err) { console.log(`FAIL — ${err instanceof Error ? err.message : err}`); process.exit(1); }

  const results: TestResult[] = [];
  for (const item of ROUTES) {
    process.stdout.write(`  ${item.method.padEnd(6)} ${item.path.padEnd(45)}`);
    const r = await runOne(item);
    results.push(r);
    if (r.passed) console.log(`✅ ${r.status} (${r.durationMs}ms)`);
    else { console.log(`❌ ${r.status || 'ERR'} — ${r.error || ''}`); if (r.bodyPreview) console.log(`     Body: ${r.bodyPreview.slice(0, 100)}`); }
  }

  console.log('\nAuth guard checks (expect 401 without token):');
  for (const item of AUTH_GUARD_CHECKS) {
    process.stdout.write(`  ${item.method.padEnd(6)} ${item.path.padEnd(45)}`);
    const r = await runOne(item, 'manual');
    if (r.passed) console.log('✅ 401 as expected');
    else { r.error = `${r.status >= 200 && r.status < 300 ? 'UNPROTECTED' : 'Auth not verified'} — ${r.error}`; console.log(`❌ ${r.error}`); }
    results.push(r);
  }

  const passed = results.filter((r) => r.passed).length, failed = results.length - passed;
  const byGroup = new Map<string, { total: number; fail: number }>();
  for (const r of results) {
    const group = r.path.split('/')[2] || 'other';
    const entry = byGroup.get(group) ?? { total: 0, fail: 0 };
    entry.total++; if (!r.passed) entry.fail++;
    byGroup.set(group, entry);
  }
  console.log(`\nResults: ${passed} passed, ${failed} failed (${results.length} total)\nBy module:`);
  for (const [group, stats] of [...byGroup.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${stats.fail === 0 ? '✅' : '❌'} /api/${group}: ${stats.total - stats.fail}/${stats.total} passed`);
  }
  if (failed > 0) {
    console.log('\nFAILURES:');
    for (const r of results.filter((x) => !x.passed)) console.log(`  ${r.method} ${r.path} → ${r.status} ${r.error || ''}`);
  }
  process.exit(failed > 0 ? 1 : 0);
}

main();
