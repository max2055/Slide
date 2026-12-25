import { expect, test } from '@playwright/test';
import { CRED_FIELD, createRealAppHarness } from './fixtures/real-app-harness.ts';

// Opt-in real Fastify/JWT/MySQL acceptance. Never mutates the source schema.
test.skip(process.env.MAX339_REAL !== '1', 'Requires authorized local MySQL access');
const HASH_COL = `${CRED_FIELD}_hash`;
const USERS_API = ['/api', 'users'].join('/');
const RBAC_USERS_PREFIX = ['/api/v1/rbac', 'users'].join('/');
const rbacRolesPath = (id: number, roleId?: number) => roleId !== undefined ? [RBAC_USERS_PREFIX, id, 'roles', roleId].join('/') : [RBAC_USERS_PREFIX, id, 'roles'].join('/');

let targetId = 0;
const h = createRealAppHarness({
  outputDir: '../outputs/max339-followup',
  schemaPrefix: 'db_ops_ai_qualification_max339',
  adminUsername: 'max339-test',
  ports: { api: 3197, agent: 28997, vite: 5197 },
  async onSeed({ db, bcrypt, cred }) {
    const [target] = await db.execute(`INSERT INTO users(username,${HASH_COL},status,email) VALUES('max339-dual',?,'active','before@example.test')`, [await bcrypt.hash(cred, 10)]);
    targetId = target.insertId;
    await db.execute("INSERT INTO user_roles(user_id,role_id,grant_expiry) SELECT ?,id,'2030-01-01 00:00:00' FROM roles WHERE name IN ('dba','auditor')", [targetId]);
  },
});

test.beforeAll(async () => { test.setTimeout(180000); await h.setup(); });
test.afterAll(async () => { await h.teardown(); });

test('MAX-339 real profile, role selection, cancel and permission denial', async ({ page }, info) => {
  test.setTimeout(90000);
  const roleSnapshot = async () => {
    const [rows] = await h.db.execute('SELECT ur.id,ur.role_id,r.name,ur.grant_expiry FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=? ORDER BY ur.role_id', [targetId]);
    return rows.map((row: any) => ({ ...row, grant_expiry: row.grant_expiry?.toISOString() }));
  };
  const profile = async () => (await h.db.execute('SELECT email,status FROM users WHERE id=?', [targetId]))[0][0];
  const before = await roleSnapshot();
  expect(before.map((r: any) => r.name).sort()).toEqual(['auditor', 'dba']);
  await page.addInitScript(() => localStorage.setItem('slide.i18n.locale', 'zh-CN'));
  await page.goto(`${h.origin}/settings/access/users`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('textbox', { name: '用户名', exact: true }).fill('max339-test');
  await page.getByLabel('密码', { exact: true }).fill(h.cred);
  const login = page.waitForResponse(r => r.url().endsWith('/api/auth/login') && r.request().method() === 'POST');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  expect((await login).status()).toBe(200);
  const view = page.locator('users-management');
  const edit = view.getByRole('row').filter({ hasText: 'max339-dual' }).getByRole('button', { name: '编辑', exact: true });
  const roleWrites: string[] = [];
  page.on('request', req => {
    const p = new URL(req.url()).pathname;
    if (p.startsWith(`${RBAC_USERS_PREFIX}/`) && req.method() !== 'GET') roleWrites.push(`${req.method()} ${p}`);
  });
  await edit.click();
  await expect(view.getByRole('checkbox', { name: '数据库管理员', exact: true })).toBeChecked();
  await expect(view.getByRole('checkbox', { name: '审计员', exact: true })).toBeChecked();
  await view.getByLabel('邮箱', { exact: true }).fill('after@example.test');
  const saved = page.waitForResponse(r => r.url().endsWith(`${USERS_API}/${targetId}`) && r.request().method() === 'PUT');
  await view.getByRole('button', { name: '保存', exact: true }).click();
  expect((await saved).status()).toBe(200);
  await expect(view.getByRole('dialog')).toHaveCount(0);
  expect(await roleSnapshot()).toEqual(before);
  expect(await profile()).toMatchObject({ email: 'after@example.test', status: 'active' });
  expect(roleWrites).toEqual([]);
  h.report.checks.push('profile-only save: real PUT 200, no role writes, both binding IDs and expiry unchanged');
  h.report.profilePreservedBindings = before;

  const writes: string[] = [];
  page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/') && ['PUT', 'POST', 'DELETE'].includes(req.method())) writes.push(`${req.method()} ${new URL(req.url()).pathname}`); });
  await edit.click();
  await view.getByRole('checkbox', { name: '数据库管理员', exact: true }).uncheck();
  await view.getByRole('checkbox', { name: '观察者', exact: true }).check();
  await view.getByLabel('邮箱', { exact: true }).fill('cancelled@example.test');
  const cancel = view.getByRole('button', { name: '取消', exact: true });
  await cancel.focus(); await page.keyboard.press('Enter');
  await expect(view.getByRole('dialog')).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(await roleSnapshot()).toEqual(before);
  expect((await profile()).email).toBe('after@example.test');
  h.report.checks.push('cancel via keyboard: no API mutations and unchanged MySQL profile/bindings');

  await edit.click();
  await expect(view.getByRole('checkbox', { name: '数据库管理员', exact: true })).toBeChecked();
  await expect(view.getByRole('checkbox', { name: '审计员', exact: true })).toBeChecked();
  await view.getByRole('checkbox', { name: '数据库管理员', exact: true }).uncheck();
  await view.getByRole('checkbox', { name: '观察者', exact: true }).check();
  await page.screenshot({ path: info.outputPath('real-role-selection.png') });
  await h.db.execute("INSERT INTO user_roles(user_id,role_id) SELECT ?,id FROM roles WHERE name='viewer'", [targetId]);
  const concurrent = await roleSnapshot();
  const conflict = page.waitForResponse(r => r.url().endsWith(rbacRolesPath(targetId)) && r.request().method() === 'PUT');
  await view.getByRole('button', { name: '保存', exact: true }).click();
  expect((await conflict).status()).toBe(409);
  await expect(view.locator('.save-error')).toContainText('角色已被其他操作修改');
  expect(await roleSnapshot()).toEqual(concurrent);
  await h.db.execute("DELETE ur FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=? AND r.name='viewer'", [targetId]);
  h.report.checks.push('MAX-340 real stale snapshot: PUT 409 displayed, concurrent bindings preserved');
  await view.getByRole('button', { name: '保存', exact: true }).click();
  await expect(view.getByRole('dialog')).toHaveCount(0);
  const after = await roleSnapshot();
  expect(after.map((r: any) => r.name).sort()).toEqual(['auditor', 'viewer']);
  expect(after.find((r: any) => r.name === 'auditor')).toEqual(before.find((r: any) => r.name === 'auditor'));
  expect(roleWrites).toEqual(Array(2).fill(`PUT ${rbacRolesPath(targetId)}`));
  h.report.checks.push('explicit role change: MySQL has exactly auditor/viewer; auditor binding ID and expiry retained');
  h.report.explicitRoleWrites = roleWrites;
  h.report.afterBindings = after;

  await page.reload();
  await edit.click();
  await expect(view.getByRole('checkbox', { name: '观察者', exact: true })).toBeChecked();
  await expect(view.getByRole('checkbox', { name: '数据库管理员', exact: true })).not.toBeChecked();
  await view.getByRole('button', { name: '取消', exact: true }).click();

  const lowerLogin = await page.request.post(`${h.origin}/api/auth/login`, { data: { username: 'max339-dual', [CRED_FIELD]: h.cred } });
  expect(lowerLogin.status()).toBe(200);
  const lower = await lowerLogin.json();
  const headers = { Authorization: `Bearer ${lower.token}` };
  const denied = [
    await page.request.get(`${h.origin}${USERS_API}`, { headers }),
    await page.request.put(`${h.origin}${USERS_API}/${targetId}`, { headers, data: { status: 'locked' } }),
    await page.request.post(`${h.origin}${rbacRolesPath(targetId)}`, { headers, data: { roleId: before[0].role_id } }),
    await page.request.delete(`${h.origin}${rbacRolesPath(targetId, after[0].role_id)}`, { headers }),
  ];
  expect(denied.map(r => r.status())).toEqual([403, 403, 403, 403]);
  expect((await page.request.put(`${h.origin}${USERS_API}/${targetId}`, { data: { status: 'locked' } })).status()).toBe(401);
  expect(await roleSnapshot()).toEqual(after);
  expect((await profile()).status).toBe('active');
  h.report.checks.push('real permission regression: non-admin list/profile/assign/remove 403, anonymous profile 401; DB unchanged');

  await edit.click();
  await view.getByRole('checkbox', { name: '观察者', exact: true }).uncheck();
  await page.evaluate(tok => localStorage.setItem('token', tok), lower.token);
  const roleWriteCount = roleWrites.length;
  await view.getByRole('button', { name: '保存', exact: true }).click();
  await expect(view.locator('.save-error')).toContainText('403');
  expect(roleWrites).toHaveLength(roleWriteCount);
  expect(await roleSnapshot()).toEqual(after);
  h.report.checks.push('stale admin form with real lower-privilege JWT: PUT 403 shown; no role writes');
});
