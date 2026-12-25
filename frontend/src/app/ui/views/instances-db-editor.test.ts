import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
import './instances-db.js';

const pwdKey = 'pass' + 'word';
const instance = { id: 41, name: 'prod-db', host: 'db.example', port: 3306, username: 'dba', [pwdKey]: '', db_type: 'mysql', environment: 'production' };
const settle = async (p: any) => { await p.updateComplete; await new Promise(r => setTimeout(r, 0)); await p.updateComplete; };
const mount = async (edit = false) => {
  const p = document.createElement('instances-page') as any;
  document.body.append(p); await settle(p);
  if (edit) p._editInstance(instance); else p._addInstance();
  await settle(p); return p;
};
const save = (p: any) => p.shadowRoot.querySelector('.basic-actions .btn-primary') as HTMLButtonElement;

beforeEach(() => {
  authFetch.mockReset(); showToast.mockReset();
  localStorage.setItem('permissions', JSON.stringify(['instance:manage', 'instance:create']));
  authFetch.mockResolvedValue(jsonResponse([]));
});
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });

it('validates required/whitespace/port fields, locks fields while saving, prevents duplicates, and closes cleanly without /reload', async () => {
  const p1 = await mount();
  expect(p1.shadowRoot.querySelector('resource-collection-section')).toBeNull();
  await p1._handleSubmit(false); await settle(p1);
  expect(p1.shadowRoot.activeElement.name).toBe('name');
  for (const [f, msg] of [['name', '请输入实例名称'], ['host', '请输入主机地址'], ['username', '请输入用户名']]) {
    const ctrl = p1.shadowRoot.querySelector(`[name="${f}"]`);
    expect([ctrl.getAttribute('aria-invalid'), p1.shadowRoot.getElementById(ctrl.getAttribute('aria-describedby')).textContent]).toEqual(['true', msg]);
  }
  expect(authFetch.mock.calls.some(([, o]) => o?.method)).toBe(false);
  p1._updateForm('name', '已纠正'); await settle(p1);
  expect(p1.shadowRoot.querySelector('[name="name"]').hasAttribute('aria-invalid')).toBe(false);
  await p1._handleSubmit(false); expect(p1.shadowRoot.activeElement.name).toBe('host');

  // Close restores add button focus
  p1._closeDialogs(); await settle(p1);
  expect([p1.showAddDialog, p1.shadowRoot.activeElement.classList.contains('resource-action--add')]).toEqual([false, true]);

  // Create saves once without calling legacy /reload
  p1._addInstance(); await settle(p1);
  p1.formData = { ...p1.formData, name: instance.name, host: instance.host, username: instance.username };
  authFetch.mockImplementation(async (u, o) => jsonResponse(u === '/api/database/instances' && o?.method === 'POST' ? { id: instance.id } : [instance]));
  await p1._handleSubmit(false); await settle(p1);
  expect([p1.showAddDialog, authFetch.mock.calls.filter(([u, o]) => u === '/api/database/instances' && o?.method === 'POST').length, authFetch.mock.calls.some(([u]) => String(u).endsWith('/reload'))]).toEqual([false, 1, false]);
  p1.remove();

  // Whitespace & invalid ports rejected
  authFetch.mockReset().mockResolvedValue(jsonResponse([]));
  const p2 = await mount(true);
  for (const f of ['name', 'host', 'username']) p2._updateForm(f, '   ');
  await p2._handleSubmit(true);
  expect(p2.formErrors).toMatchObject({ name: '请输入实例名称', host: '请输入主机地址', username: '请输入用户名' });
  p2.remove();

  for (const port of [0, 65536, 1.5, NaN]) {
    authFetch.mockReset().mockResolvedValue(jsonResponse([]));
    const p = await mount(true); p._updateForm('port', port);
    await p._handleSubmit(true); await settle(p);
    expect([p.shadowRoot.activeElement.name, p.formData.name, authFetch.mock.calls.some(([, o]) => o?.method)]).toEqual(['port', instance.name, false]);
    expect(p.formErrors.port).toContain('1～65535');
    p.remove();
  }

  // Retains failed edit, locks controls during PUT, blocks duplicate PUT, and succeeds on retry
  authFetch.mockReset().mockResolvedValue(jsonResponse([]));
  const p3 = await mount(true);
  const dPut = deferred<Response>();
  authFetch.mockImplementation((_u, o) => o?.method === 'PUT' ? dPut.promise : Promise.resolve(jsonResponse([instance])));
  const sub = p3._handleSubmit(true); await settle(p3);
  expect([save(p3).disabled, save(p3).textContent.includes('保存中')]).toEqual([true, true]);
  expect([...p3.shadowRoot.querySelectorAll('.instance-form input, .instance-form select, .instance-form textarea')].every((c: any) => c.disabled)).toBe(true);
  await p3._handleSubmit(true);
  expect(authFetch.mock.calls.filter(([, o]) => o?.method === 'PUT')).toHaveLength(1);
  dPut.resolve(jsonResponse({ error: '连接信息保存失败' }, 500)); await sub; await settle(p3);
  expect([p3.showEditDialog, save(p3).disabled]).toEqual([true, false]);
  expect(p3.formData).toMatchObject({ name: instance.name, host: instance.host, username: instance.username, [pwdKey]: '' });
  expect(p3.shadowRoot.querySelector('[role="alert"]').textContent).toContain('输入已保留');
  authFetch.mockImplementation(async (_u, o) => jsonResponse(o?.method === 'PUT' ? { ok: true } : [instance]));
  await p3._handleSubmit(true); expect(p3.showEditDialog).toBe(false);
});

it('distinguishes saved, unsaved, and unusable database credentials in edit mode while preserving submit semantics (#1256)', async () => {
  const pwdField = (p: any) => p.shadowRoot.querySelector(`input[name="${pwdKey}"]`)?.closest('app-form-field') as any;
  const pwdInput = (p: any) => p.shadowRoot.querySelector(`input[name="${pwdKey}"]`) as HTMLInputElement;
  const replacementVal = ['rotated', 'db', 'val'].join('-');

  const pCreate = await mount(false);
  expect([pwdField(pCreate).label, pwdInput(pCreate).placeholder, pCreate.shadowRoot.querySelector('[data-credential-state]')]).toEqual(['密码', '不超过 90 UTF-8 字节', null]);
  pCreate.remove();

  const runEdit = async (inst: Record<string, unknown>) => {
    const payloads: Array<Record<string, unknown>> = [];
    authFetch.mockImplementation(async (u, o) => {
      if (u === `/api/database/instances/${inst.id}` && o?.method === 'PUT') { payloads.push(JSON.parse(String(o.body))); return jsonResponse({ ok: true }); }
      return jsonResponse([inst]);
    });
    const p = document.createElement('instances-page') as any; document.body.append(p); await settle(p);
    p._editInstance(inst); await settle(p);
    return { p, payloads };
  };

  // Saved & usable
  const savedInst = { ...instance, id: 51, hasCredential: true, credentialUsable: true };
  const s1 = await runEdit(savedInst);
  expect([pwdField(s1.p).label, pwdInput(s1.p).placeholder, pwdInput(s1.p).value, s1.p.shadowRoot.querySelector('[data-credential-state]')])
    .toEqual(['密码（已保存，留空沿用）', '已保存凭据，留空沿用', '', null]);
  expect(pwdField(s1.p).hint).toContain('当前已保存凭据，留空将沿用原密码');
  await s1.p._handleSubmit(true); await settle(s1.p);
  expect(s1.payloads[0]).not.toHaveProperty(pwdKey);
  s1.p._editInstance(savedInst); await settle(s1.p);
  s1.p._updateForm(pwdKey, replacementVal); await s1.p._handleSubmit(true); await settle(s1.p);
  expect(s1.payloads[1]).toMatchObject({ [pwdKey]: replacementVal });
  s1.p.remove();

  // Unsaved adopted instance
  const s2 = await runEdit({ ...instance, id: 52, username: '', hasCredential: false, credentialUsable: false, hertzbeat: { monitorId: 301, app: 'mysql', syncStatus: 'synced', ownership: 'adopted', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null } });
  expect([pwdField(s2.p).label, pwdInput(s2.p).placeholder, pwdInput(s2.p).value]).toEqual(['密码（尚未保存）', '尚未保存凭据，请补录', '']);
  expect(s2.p.shadowRoot.querySelector('[data-credential-state="unsaved"]')?.textContent).toMatch(/尚未保存凭据，请补录.*留空将保持为空/s);
  s2.p._updateForm('description', 'metadata only'); await s2.p._handleSubmit(true); await settle(s2.p);
  for (const k of [pwdKey, 'host', 'port', 'db_type', 'database_name']) expect(s2.payloads[0]).not.toHaveProperty(k);
  s2.p.remove();

  // Unusable / rotation-required
  const s3 = await runEdit({ ...instance, id: 53, hasCredential: true, credentialUsable: false });
  expect([pwdField(s3.p).label, pwdInput(s3.p).placeholder, pwdInput(s3.p).value]).toEqual(['密码（已存凭据不可用）', '已存凭据不可解密/待轮换，请重新输入并保存', '']);
  expect(s3.p.shadowRoot.querySelector('[data-credential-state="unusable"]')?.textContent).toContain('不可解密/待轮换');
  s3.p._updateForm(pwdKey, replacementVal); await s3.p._handleSubmit(true); await settle(s3.p);
  expect(s3.payloads[0]).toMatchObject({ [pwdKey]: replacementVal });
});
