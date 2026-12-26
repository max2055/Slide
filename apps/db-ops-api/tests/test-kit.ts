export interface MultiVariant {
  name: string;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
  assert?: (res: Response, body: unknown) => VariantResult;
}
export interface VariantResult { passed: boolean; details: string[]; }
export interface WorkflowStep {
  name: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: Record<string, unknown>;
  extract?: string;
  assert?: (res: Response, body: unknown, vars: Record<string, unknown>) => boolean | string;
}
export interface WorkflowResult {
  passed: boolean;
  stepResults: Array<{ name: string; passed: boolean; status: number; error?: string }>;
  errors: string[];
}
export interface TypeAssertion {
  field: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null';
  nullable?: boolean;
}
export interface SmokeCase {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  name: string;
  body?: Record<string, unknown>;
  variants?: { param: string; values: Array<{ label: string; value: unknown }> };
  expect?: number[];
}

let BASE_URL = 'http://localhost:3000';
let authToken: string | null = null;
const failures: string[] = [];
const warnings: string[] = [];

export const setBaseUrl = (url: string) => { BASE_URL = url; };
export const setToken = (t: string) => { authToken = t; };
export const getToken = () => authToken;
export const getBaseUrl = () => BASE_URL;
export const getFailures = () => failures;
export const getWarnings = () => warnings;
export const resetState = () => { failures.length = 0; warnings.length = 0; };

export async function readResponseBody(res: Response): Promise<{ isJson: true; raw: unknown } | { isJson: false; raw: string }> {
  const text = await res.text();
  try { return { isJson: true, raw: JSON.parse(text) }; } catch { return { isJson: false, raw: text }; }
}

async function request(method: string, path: string, body?: Record<string, unknown>, query?: Record<string, string>) {
  const url = new URL(path, BASE_URL);
  if (query) Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch(url.toString(), { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { res, raw: (await readResponseBody(res)).raw };
}

export function assertShape(label: string, body: unknown, assertions: TypeAssertion[]): string[] {
  if (!body || typeof body !== 'object') return [`[${label}] body is not an object: ${typeof body}`];
  const obj = body as Record<string, unknown>, errors: string[] = [];
  for (const a of assertions) {
    const val = obj[a.field];
    if (val === undefined || val === null) { if (!a.nullable) errors.push(`[${label}] ${a.field}: expected ${a.type}, got null/undefined`); continue; }
    const actual = Array.isArray(val) ? 'array' : typeof val;
    if (actual !== a.type) errors.push(`[${label}] ${a.field}: expected ${a.type}, got ${actual}`);
  }
  return errors;
}

export async function multiTest(label: string, method: string, path: string, variants: MultiVariant[], base?: { body?: Record<string, unknown>; query?: Record<string, string> }) {
  const errors: string[] = [];
  let passed = 0, failed = 0;
  for (const v of variants) {
    const body = { ...(base?.body || {}), ...(v.body || {}) }, query = { ...(base?.query || {}), ...(v.query || {}) };
    try {
      const { res, raw } = await request(method, path, Object.keys(body).length ? body : undefined, Object.keys(query).length ? query : undefined);
      if (v.assert) {
        const result = v.assert(res, raw);
        if (result.passed) { passed++; console.log(`  ✅ ${v.name}`); }
        else { failed++; const detail = result.details.join('; '); console.log(`  ❌ ${v.name} — ${detail}`); errors.push(`[${label}] ${v.name}: ${detail}`); }
      } else if (res.ok) { passed++; console.log(`  ✅ ${v.name}`); }
      else {
        failed++;
        const preview = (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 80);
        console.log(`  ❌ ${v.name} — HTTP ${res.status}: ${preview}`);
        errors.push(`[${label}] ${v.name}: HTTP ${res.status}`);
      }
    } catch (err: unknown) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  ❌ ${v.name} — ERR: ${msg}`);
      errors.push(`[${label}] ${v.name}: ${msg}`);
    }
  }
  return { passed, failed, errors };
}

export async function workflow(label: string, steps: WorkflowStep[]): Promise<WorkflowResult> {
  const vars: Record<string, unknown> = {}, stepResults: WorkflowResult['stepResults'] = [], errors: string[] = [];
  for (const step of steps) {
    try {
      const { res, raw } = await request(step.method, resolvePathTemplates(step.path, vars), resolveBodyTemplates(step.body, vars));
      if (step.extract && raw && typeof raw === 'object') {
        const val = (raw as Record<string, unknown>)[step.extract];
        if (val !== undefined) vars[step.extract] = val;
      }
      let passed = res.ok, assertErr = '';
      if (step.assert) {
        const result = step.assert(res, raw, vars);
        if (typeof result === 'string') { passed = false; assertErr = result; } else passed = result;
      }
      stepResults.push({ name: step.name, passed, status: res.status, error: assertErr || undefined });
      if (passed) console.log(`  ✅ ${step.name}`);
      else { console.log(`  ❌ ${step.name} — ${assertErr || `HTTP ${res.status}`}`); errors.push(`[${label}] ${step.name}: ${assertErr || `HTTP ${res.status}`}`); }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      stepResults.push({ name: step.name, passed: false, status: 0, error: msg });
      console.log(`  ❌ ${step.name} — ERR: ${msg}`);
      errors.push(`[${label}] ${step.name}: ${msg}`);
    }
  }
  return { passed: errors.length === 0, stepResults, errors };
}

function templateValue(key: string, vars: Record<string, unknown>, where: string): unknown {
  if (!key || !Object.prototype.hasOwnProperty.call(vars, key) || vars[key] === undefined) throw new Error(`unresolved ${where} template \${{${key}}}`);
  return vars[key];
}

function resolvePathTemplates(path: string, vars: Record<string, unknown>): string {
  const resolved = path.replace(/\$\{\{(.*?)\}\}/g, (_m, key: string) => {
    const value = templateValue(key, vars, 'path');
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw new Error(`path template \${{${key}}} is not a scalar`);
    return encodeURIComponent(String(value));
  });
  if (resolved.includes('${{')) throw new Error(`unresolved path template: ${path}`);
  return resolved;
}

function rejectNestedTemplates(value: unknown, at: string): void {
  if (Array.isArray(value)) { value.forEach((item, i) => rejectNestedTemplates(item, `${at}[${i}]`)); return; }
  if (value && typeof value === 'object') { for (const [k, v] of Object.entries(value)) rejectNestedTemplates(v, `${at}.${k}`); return; }
  if (typeof value === 'string' && value.includes('${{')) throw new Error(`nested template is outside the supported contract at ${at}`);
}

function resolveBodyTemplates(body: Record<string, unknown> | undefined, vars: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!body) return undefined;
  const resolved: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === 'string' && v.startsWith('${{') && v.endsWith('}}') && v.indexOf('${{', 1) === -1) { resolved[k] = templateValue(v.slice(3, -2), vars, 'body'); continue; }
    rejectNestedTemplates(v, k);
    resolved[k] = v;
  }
  return resolved;
}

export async function smoke(cases: SmokeCase[]) {
  let passed = 0, failed = 0;
  for (const item of cases) {
    if (item.variants) {
      const variants: MultiVariant[] = item.variants.values.map((v) => ({ name: `${item.name} (${item.variants!.param}=${v.label})`, body: { ...(item.body || {}), [item.variants!.param]: v.value } }));
      const r = await multiTest(item.name, item.method, item.path, variants);
      passed += r.passed; failed += r.failed;
    } else {
      const { res, raw } = await request(item.method, item.path, item.body);
      if ((item.expect || [200]).includes(res.status)) { passed++; console.log(`  ✅ ${item.name}`); }
      else { failed++; console.log(`  ❌ ${item.name} — HTTP ${res.status}: ${(typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 80)}`); }
    }
  }
  return { passed, failed };
}
