import { afterEach, expect, it, vi } from 'vitest';
import { SETTINGS_GROUPS, canAccessSettingsItem } from '../settings-navigation.js';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './source-settings.js';

afterEach(() => { document.body.replaceChildren(); authFetch.mockReset(); localStorage.clear(); history.replaceState({}, '', '/'); });
const settle = () => new Promise(r => setTimeout(r, 10));
const ghCfg = { provider: 'github', baseUrl: 'https://github.com', repositoryPath: 'owner/repo', allowedPaths: [], allowModelContent: false };
async function mount(perms?: string[]) {
  if (perms) localStorage.setItem('permissions', JSON.stringify(perms));
  const view = document.createElement('source-settings') as any;
  document.body.append(view); await settle();
  return { view, root: view.shadowRoot as ShadowRoot };
}

it('registers platform settings entry, renders inline form rows, disables reader mutations, and clears single-use sync tokens', async () => {
  const item = SETTINGS_GROUPS.find(g => g.id === 'platform')?.items.find(i => i.id === 'source');
  expect(item).toBeTruthy();
  expect(canAccessSettingsItem(item!, new Set(['admin:*']))).toBe(true);

  authFetch.mockRejectedValue(new Error('offline'));
  const m1 = await mount();
  const fields = [...m1.root.querySelectorAll<any>('app-form-field')];
  expect(fields.length).toBeGreaterThan(0);
  expect(fields.every(f => f.inline)).toBe(true);
  expect(fields[0].querySelector('select')).not.toBeNull();
  expect([...fields[0].shadowRoot!.querySelector('.form-field')!.children].map((n: Element) => n.className)).toEqual(['form-label', 'form-control', 'form-hint']);
  m1.view.remove();

  authFetch.mockImplementation(async (u: string) => u.endsWith('/manifest') ? jsonResponse({ error: 'SOURCE_NOT_CONFIGURED' }, 404) : jsonResponse({ config: null }));
  const m2 = await mount(['config:view']);
  expect(m2.root.querySelector('[data-action="sync"]')).toBeNull();
  expect(m2.root.querySelector<HTMLInputElement>('input[type="url"]')?.disabled).toBe(true);
  m2.view.remove();

  authFetch.mockImplementation(async (u: string) => jsonResponse(u.endsWith('/config') ? { config: null } : { releaseId: 'release-test', commitSha: 'abc', treeDigest: 'digest', signature: 'signed', files: [] }));
  const m3 = await mount(['*']);
  expect(m3.root.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
  const tokIn = m3.root.querySelector<HTMLInputElement>('input[type="password"]')!;
  tokIn.value = 'one-time-token'; tokIn.dispatchEvent(new Event('input')); await settle();
  m3.root.querySelector<HTMLButtonElement>('[data-action="sync"]')!.click(); await settle();
  expect(authFetch).toHaveBeenCalledWith('/api/platform/source/sync', expect.objectContaining({ method: 'POST', body: JSON.stringify({ token: 'one-time-token' }) }));
  expect(tokIn.value).toBe('');
  expect(JSON.stringify(localStorage)).not.toContain('one-time-token');
});

it('saves GitLab subgroup/ref configs, renders unbound partial vs complete advisory snapshots, and preserves dirty edits on reload', async () => {
  const glCfg = { provider: 'gitlab', baseUrl: 'https://gitlab.example.test', repositoryPath: 'group/subgroup/repo', gitUsername: 'gitlab+deploy-token-7', allowedPaths: ['src/'], allowModelContent: false };
  authFetch.mockImplementation(async (u: string) => jsonResponse(u.endsWith('/config') ? { config: glCfg } : { files: [], commitSha: 'a'.repeat(40), treeDigest: 'b'.repeat(64) }));
  const m1 = await mount(['admin:*']);
  expect(m1.root.querySelector<HTMLInputElement>('[aria-label="仓库路径"]')!.value).toBe(glCfg.repositoryPath);
  expect(m1.root.querySelector<HTMLInputElement>('[aria-label="Git 用户名"]')!.value).toBe(glCfg.gitUsername);
  m1.root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await settle();
  expect(authFetch).toHaveBeenCalledWith('/api/platform/source/config', expect.objectContaining({ method: 'PUT', body: JSON.stringify(glCfg) }));
  m1.view.remove();

  // Partial unbound HTTP snapshot + skipped browse
  const refCfg = { provider: 'gitlab', baseUrl: 'http://gitlab.internal', repositoryPath: 'group/repo', ref: 'release', allowedPaths: [], allowModelContent: false };
  const manifest = { releaseId: 'source-1', commitSha: 'a'.repeat(40), treeDigest: 'b'.repeat(64), files: [], signature: 'signed', completeness: 'partial', skippedFiles: [{ path: 'src/config.json', reason: 'SOURCE_SENSITIVE_CONTENT' }], verification: { status: 'repository-unbound', reason: 'SOURCE_DEPLOYMENT_UNKNOWN' } };
  authFetch.mockImplementation(async (u: string) => jsonResponse(u.endsWith('/config') ? { config: refCfg } : manifest));
  const m2 = await mount(['admin:*']);
  const refIn = m2.root.querySelector<HTMLInputElement>('[aria-label="分支、标签或 Commit"]')!;
  expect(refIn.value).toBe('release');
  refIn.value = 'main'; refIn.dispatchEvent(new Event('input'));
  m2.root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await settle();
  expect(authFetch).toHaveBeenCalledWith('/api/platform/source/config', expect.objectContaining({ body: JSON.stringify({ ...refCfg, ref: 'main' }) }));
  const mv2 = m2.root.querySelector('source-manifest') as any;
  expect(mv2.shadowRoot.textContent).toMatch(/未验证部署一致性.*部分同步|部分同步.*未验证部署一致性/s);
  expect(mv2.shadowRoot.textContent).not.toContain('src/config.json');
  await mv2.browse('skipped'); await settle();
  expect(mv2.shadowRoot.textContent).toContain('src/config.json');
  m2.view.remove();

  // Advisory files stay complete (not partial)
  history.replaceState({}, '', '/');
  authFetch.mockImplementation(async (u: string) => jsonResponse(u.endsWith('/config') ? { config: null } : {
    releaseId: 'source-advisory', files: [{ path: 'src/config.json', bytes: 100 }], completeness: 'complete',
    skippedFiles: [], warnings: [{ path: 'src/config.json', reason: 'SOURCE_SENSITIVE_CONTENT' }], verification: { status: 'repository-unbound' },
  }));
  const m3 = await mount();
  const mv3 = m3.root.querySelector('source-manifest') as any;
  expect(mv3.shadowRoot.textContent).toContain('文件已保留');
  expect(mv3.shadowRoot.textContent).toContain('同步完成');
  expect(mv3.shadowRoot.textContent).not.toContain('部分同步');
  expect(mv3.shadowRoot.textContent).toContain('已跳过');
  await mv3.browse('warnings'); await settle();
  expect(mv3.shadowRoot.textContent).toMatch(/src\/config\.json.*含疑似敏感信息|含疑似敏感信息.*src\/config\.json/s);
  m3.view.remove();

  // Dirty fields preserved across reload
  let srvCfg = { ...ghCfg, ref: 'main' };
  authFetch.mockImplementation(async (u: string) => jsonResponse(u.endsWith('/config') ? { config: srvCfg } : { files: [] }));
  const m4 = await mount(['admin:*']);
  const f = m4.root.querySelector<HTMLInputElement>('[aria-label="仓库路径"]')!;
  f.value = 'owner/local-edit'; f.dispatchEvent(new Event('input')); await settle();
  srvCfg = { ...srvCfg, ref: 'server-change' };
  await m4.view.load(); await settle();
  expect([f.value, m4.root.querySelector<HTMLInputElement>('[aria-label="分支、标签或 Commit"]')!.value]).toEqual(['owner/local-edit', 'main']);
  expect(m4.root.textContent).toContain('请先保存配置');
});

it.each([{ manifestStatus: 200, credentialStatus: 503 }, { manifestStatus: 503, credentialStatus: 200 }])(
  'X04 keeps the saved repository current when old manifest=$manifestStatus and credential refresh=$credentialStatus',
  async ({ manifestStatus, credentialStatus }) => {
    const orig = { ...ghCfg, repositoryPath: 'owner/original', ref: 'main' };
    const curr = { ...ghCfg, repositoryPath: 'owner/current', ref: 'release' };
    const origCred = { identity: 'a'.repeat(64), hasSavedToken: true }, currCred = { identity: 'b'.repeat(64), hasSavedToken: false };
    const oldManifest = deferred<Response>(), credRefresh = deferred<Response>();
    let saved = false, refreshing = false;
    authFetch.mockImplementation(async (u: string, o?: RequestInit) => {
      if (u.endsWith('/manifest')) return saved ? jsonResponse({ releaseId: 'current-snapshot', files: [] }) : oldManifest.promise;
      if (u.endsWith('/sync')) return jsonResponse({ completeness: 'complete' });
      if (o?.method === 'PUT') { expect(JSON.parse(String(o.body))).toEqual(curr); saved = true; return jsonResponse({ config: curr }); }
      if (!saved) return jsonResponse({ config: orig, credential: origCred });
      if (refreshing) return jsonResponse({ config: curr, credential: currCred });
      refreshing = true; return credRefresh.promise;
    });
    const { root } = await mount(['admin:*']);
    const manifest = root.querySelector('source-manifest')!.shadowRoot!;
    const repo = root.querySelector<HTMLInputElement>('[aria-label="仓库路径"]')!;
    const ref = root.querySelector<HTMLInputElement>('[aria-label="分支、标签或 Commit"]')!;
    const sync = root.querySelector<HTMLButtonElement>('[data-action="sync"]')!;
    expect(sync.disabled).toBe(false);
    repo.value = curr.repositoryPath; repo.dispatchEvent(new Event('input'));
    ref.value = curr.ref; ref.dispatchEvent(new Event('input'));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await settle();
    expect(refreshing).toBe(true);

    oldManifest.resolve(manifestStatus === 200 ? jsonResponse({ releaseId: 'old-snapshot', files: [] }) : jsonResponse({ error: 'SOURCE_STORAGE_UNAVAILABLE' }, manifestStatus));
    await settle();
    expect(manifest.textContent).toContain('current-snapshot');
    expect(manifest.textContent).not.toContain('old-snapshot');
    expect(manifest.querySelector('[role="alert"]')).toBeNull();

    credRefresh.resolve(credentialStatus === 200 ? jsonResponse({ config: curr, credential: currCred }) : jsonResponse({ error: 'SOURCE_STORAGE_UNAVAILABLE' }, credentialStatus));
    await settle();
    expect([repo.value, ref.value, sync.disabled]).toEqual([curr.repositoryPath, curr.ref, true]);
    const tokIn = root.querySelector<HTMLInputElement>('[aria-label="同步令牌"]')!;
    tokIn.value = 'one-time-current'; tokIn.dispatchEvent(new Event('input')); await settle();
    if (credentialStatus === 503) {
      expect(root.querySelector('[role="alert"]')?.textContent).toContain('服务端源码存储不可用');
      expect(sync.disabled).toBe(true);
      root.querySelector<HTMLButtonElement>('.btn-refresh')!.click(); await settle();
      expect(root.querySelector('[role="alert"]')).toBeNull();
    }
    expect(sync.disabled).toBe(false);
    sync.click(); await settle();
    expect(authFetch).toHaveBeenCalledWith('/api/platform/source/sync', expect.objectContaining({ body: JSON.stringify({ token: 'one-time-current', expectedIdentity: currCred.identity }) }));
    expect(tokIn.value).toBe('');
  },
);

it('manages saved credentials, explicit opt-in retention, unsaved-config guards, and duplicate-sync blocking', async () => {
  // Reentry, replace, delete
  const cred = { identity: 'a'.repeat(64), hasSavedToken: true };
  authFetch.mockImplementation(async (u: string, o?: any) => {
    if (u.endsWith('/credential') && o?.method === 'DELETE') cred.hasSavedToken = false;
    return jsonResponse(u.endsWith('/config') ? { config: ghCfg, credential: cred } : u.endsWith('/credential') ? cred : { files: [] });
  });
  const m1 = await mount(['admin:*']);
  const sync1 = m1.root.querySelector<HTMLButtonElement>('[data-action="sync"]')!;
  expect(sync1.disabled).toBe(false); sync1.click(); await settle();
  expect(authFetch).toHaveBeenCalledWith('/api/platform/source/sync', expect.objectContaining({ body: JSON.stringify({ token: '', expectedIdentity: cred.identity }) }));
  const tok1 = m1.root.querySelector<HTMLInputElement>('input[type="password"]')!;
  tok1.value = 'replacement-fixture'; tok1.dispatchEvent(new Event('input')); await settle();
  m1.root.querySelector<HTMLButtonElement>('[data-action="save-token"]')!.click(); await settle();
  expect(authFetch).toHaveBeenCalledWith('/api/platform/source/credential', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ token: 'replacement-fixture', expectedIdentity: cred.identity }) }));
  expect(tok1.value).toBe('');
  m1.root.querySelector<HTMLButtonElement>('[data-action="delete-token"]')!.click(); await settle();
  expect(sync1.disabled).toBe(true);
  expect(JSON.stringify(localStorage)).not.toContain('replacement-fixture');
  m1.view.remove(); document.body.append(m1.view); await settle();
  expect(tok1.value).toBe(''); m1.view.remove();

  // Explicit opt-in retention, expired message, unsaved-config guard
  const glCfg = { ...ghCfg, provider: 'gitlab', baseUrl: 'https://gitlab.example.test', repositoryPath: 'group/repo' };
  const cred2 = { identity: 'b'.repeat(64), hasSavedToken: false };
  authFetch.mockImplementation(async (u: string) => jsonResponse(u.endsWith('/config') ? { config: glCfg, credential: cred2 } : u.endsWith('/manifest') ? { files: [] } : { error: 'SOURCE_CREDENTIAL_INVALID' }, u.endsWith('/sync') ? 400 : 200));
  const m2 = await mount(['admin:*']);
  const tok2 = m2.root.querySelector<HTMLInputElement>('input[type="password"]')!;
  tok2.value = 'expired-fixture'; tok2.dispatchEvent(new Event('input'));
  const retain = m2.root.querySelector<HTMLInputElement>('[aria-label="保留同步令牌"]')!;
  expect(retain.checked).toBe(false); retain.checked = true; retain.dispatchEvent(new Event('change')); await settle();
  m2.root.querySelector<HTMLButtonElement>('[data-action="sync"]')!.click(); await settle();
  expect(authFetch).toHaveBeenCalledWith('/api/platform/source/sync', expect.objectContaining({ body: JSON.stringify({ token: 'expired-fixture', retainToken: true, expectedIdentity: cred2.identity }) }));
  expect(m2.root.textContent).toContain('可能已过期、被撤销或缺少仓库读取权限'); expect(tok2.value).toBe('');
  const path = m2.root.querySelector<HTMLInputElement>('[aria-label="仓库路径"]')!;
  path.value = 'group/other'; path.dispatchEvent(new Event('input')); await settle();
  tok2.value = 'other-fixture'; tok2.dispatchEvent(new Event('input')); await settle();
  expect([m2.root.querySelector<HTMLButtonElement>('[data-action="sync"]')!.disabled, m2.root.querySelector<HTMLButtonElement>('[data-action="save-token"]')!.disabled]).toEqual([true, true]);
  expect(m2.root.textContent).toContain('请先保存配置');
  m2.view.remove(); expect([m2.view.token, m2.view.retainToken]).toEqual(['', false]);

  // Duplicate sync blocking & recovery clear
  let fail = true, syncCalls = 0;
  const finish = deferred<Response>();
  authFetch.mockImplementation(async (u: string) => {
    if (u.endsWith('/sync')) { syncCalls++; return fail ? jsonResponse({ error: 'SOURCE_CREDENTIAL_INVALID' }, 400) : finish.promise; }
    return jsonResponse(u.endsWith('/config') ? { config: ghCfg, credential: { hasSavedToken: true } } : { files: [] });
  });
  const m3 = await mount(['admin:*']);
  const btn = m3.root.querySelector<HTMLButtonElement>('[data-action="sync"]')!;
  btn.click(); await settle(); expect(m3.root.querySelector('[role="alert"]')).not.toBeNull();
  fail = false; btn.click(); btn.click(); await settle(); expect([syncCalls, btn.disabled]).toEqual([2, true]);
  finish.resolve(jsonResponse({})); await settle();
  expect(m3.root.querySelector('[role="alert"]')).toBeNull();
  expect(m3.root.textContent).toContain('源码同步完成');
});

it.each([
  { identity: 'c'.repeat(64), hasSavedToken: false, hasStoredToken: true },
  { identity: 'c'.repeat(64), hasSavedToken: false, hasStoredToken: true, error: 'SOURCE_SAVED_CREDENTIAL_UNAVAILABLE' },
])('allows deletion of unmatched or corrupt stored credentials %j', async credential => {
  authFetch.mockImplementation(async (u: string) => jsonResponse(u.endsWith('/config') ? { config: ghCfg, credential } : u.endsWith('/credential') ? { ...credential, hasStoredToken: false, error: undefined } : { files: [] }));
  const { root } = await mount(['admin:*']);
  expect(root.querySelector<HTMLButtonElement>('[data-action="sync"]')!.disabled).toBe(true);
  const remove = root.querySelector<HTMLButtonElement>('[data-action="delete-token"]')!;
  expect(remove.disabled).toBe(false); remove.click(); await settle();
  expect(authFetch).toHaveBeenCalledWith('/api/platform/source/credential', expect.objectContaining({ method: 'DELETE' }));
  expect(remove.disabled).toBe(true);
});

it.each(['SOURCE_SIGNING_KEY_INVALID', 'SOURCE_CREDENTIAL_INVALID', 'SOURCE_REF_NOT_FOUND', 'SOURCE_UNAVAILABLE'])('offers recovery matching failed sync %s', async code => {
  authFetch.mockImplementation(async (u: string) => jsonResponse(u.endsWith('/config') ? { config: ghCfg, credential: { identity: 'a'.repeat(64), hasSavedToken: true } } : u.endsWith('/sync') ? { error: code } : { releaseId: 'good-snapshot', files: [] }, u.endsWith('/sync') ? 503 : 200));
  const { root } = await mount(['admin:*']);
  root.querySelector<HTMLButtonElement>('[data-action="sync"]')!.click(); await settle();
  const alertText = root.querySelector('[role="alert"]')!.textContent!;
  expect(alertText).not.toMatch(/SOURCE_|Error:/);
  expect(root.textContent).not.toMatch(/重试加载|源码同步完成/);
  expect(root.querySelector<HTMLButtonElement>('[data-action="sync"]')!.disabled).toBe(false);
  expect(root.querySelector('source-manifest')!.shadowRoot!.textContent).toContain('good-snapshot');
  if (code === 'SOURCE_CREDENTIAL_INVALID') expect(alertText).toContain('GitHub');
});
