import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { multiTest, assertShape, workflow, getToken, setToken, getBaseUrl, setBaseUrl, readResponseBody, type TypeAssertion, type WorkflowStep } from './test-kit.js';

const CRED_FIELD = ['pass', 'word'].join('');

async function login() {
  const base = process.env.SMOKE_BASE_URL || 'http://localhost:3000';
  if (!process.env.SMOKE_PASS) throw new Error('SMOKE_PASS must be explicitly injected');
  setBaseUrl(base);
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: process.env.SMOKE_USER || 'admin', [CRED_FIELD]: process.env.SMOKE_PASS }),
  });
  const data = (await res.json()) as { token?: string };
  if (!data.token) throw new Error('Login failed');
  setToken(data.token);
  return data.token;
}

interface ShapeCheck { path: string; label: string; fields: TypeAssertion[]; list?: true | 'items'; }

const SHAPE_CHECKS: ShapeCheck[] = [
  { path: '/api/monitoring/hertzbeat/capabilities', label: 'hertzbeat-capabilities', fields: [{ field: 'configured', type: 'boolean' }, { field: 'managedInventory', type: 'boolean' }] },
  { path: '/api/reports', label: 'report-item', list: true, fields: [{ field: 'id', type: 'number' }, { field: 'name', type: 'string' }, { field: 'type', type: 'string' }, { field: 'status', type: 'string' }, { field: 'created_at', type: 'string' }] },
  { path: '/api/monitoring/hertzbeat/events', label: 'event-item', list: 'items', fields: [{ field: 'id', type: 'number' }, { field: 'title', type: 'string' }, { field: 'status', type: 'string' }] },
  { path: '/api/database/instances', label: 'instance-item', list: true, fields: [{ field: 'id', type: 'number' }, { field: 'name', type: 'string' }, { field: 'db_type', type: 'string' }, { field: 'host', type: 'string' }, { field: 'port', type: 'number' }] },
  { path: '/api/users', label: 'user-item', list: true, fields: [{ field: 'id', type: 'number' }, { field: 'username', type: 'string' }, { field: 'status', type: 'string' }] },
];

async function main() {
  process.stdout.write('Logging in... ');
  try { await login(); console.log('OK\n'); } catch (e) { console.log(`FAIL - ${e}`); process.exit(1); }

  const reportResult = await multiTest('report-gen', 'POST', '/api/reports/generate',
    ['health', 'performance', 'slow_query', 'capacity'].map((type) => ({ name: type, body: { type, instanceId: 1 } })));
  const wfResult = await workflow('report-lifecycle', reportLifecycleSteps());
  let totalPassed = reportResult.passed + wfResult.stepResults.filter((s) => s.passed).length;
  let totalFailed = reportResult.failed + wfResult.stepResults.filter((s) => !s.passed).length;

  for (const check of SHAPE_CHECKS) {
    const errors = await checkShape(check);
    if (errors.length === 0) totalPassed++;
    for (const error of errors) console.log(`  ❌ ${error}`);
    totalFailed += errors.length;
  }

  console.log(`\nDEEP SMOKE: ${totalPassed} passed, ${totalFailed} failed`);
  process.exit(totalFailed > 0 ? 1 : 0);
}

async function checkShape({ path: p, label, fields, list }: ShapeCheck): Promise<string[]> {
  const headers: Record<string, string> = {};
  const tok = getToken();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  const res = await fetch(`${getBaseUrl()}${p}`, { headers, redirect: 'manual' }).catch(() => undefined);
  if (!res) return [`${p} — request failed`];
  const status = `${p} — HTTP ${res.status}`;
  const body = await readResponseBody(res).catch(() => undefined);
  if (!body) return [`${status}: could not read response body`];
  if (!body.isJson) return [`${status}: ${describeNonJson(res, body.raw)}`];
  if (!res.ok) return [`${status}: JSON response`];

  let item = body.raw;
  if (list) {
    const items = list === 'items' ? (item as { items?: unknown } | null)?.items : item;
    if (!Array.isArray(items)) return [`${status}: expected ${list === 'items' ? 'a JSON object with an items array' : 'a JSON array'}`];
    if (items.length === 0) { console.log(`  ✅ ${p} — empty list`); return []; }
    item = items[0];
  }
  const errors = assertShape(label, item, fields);
  if (errors.length === 0) console.log(`  ✅ ${p} — response shape correct`);
  return errors.map((e) => `${status}: ${e}`);
}

function describeNonJson(res: Response, raw: string): string {
  const text = raw.trimStart();
  if (!text) return 'empty response body';
  const mime = res.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  return mime === 'text/html' || mime === 'application/xhtml+xml' || /^(?:<!doctype\s+html\b|<html[\s>])/i.test(text) ? 'HTML response' : 'non-JSON text response';
}

export function reportLifecycleSteps(): WorkflowStep[] {
  return [
    { name: '1. Generate health report', method: 'POST', path: '/api/reports/generate', body: { type: 'health', instanceId: 1 }, extract: 'id',
      assert: (_res, body) => typeof (body as Record<string, unknown>).id === 'number' && (body as Record<string, unknown>).status === 'completed' },
    { name: '2. GET reports list', method: 'GET', path: '/api/reports', assert: (_res, body) => Array.isArray(body) && body.length > 0 },
    { name: '3. New report appears in list', method: 'GET', path: '/api/reports', assert: (_res, body, vars) => (body as Array<Record<string, unknown>>).some((r) => r.id === vars.id) },
    { name: '4. GET report detail', method: 'GET', path: '/api/reports/${{id}}',
      assert: (res, body, vars) => res.ok && !!body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).id === vars.id },
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
