import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, showToast } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));

import './instances-db.js';
import {
  buildTestConnectionPayload,
  normalizeConnectionTestMessage,
  validateTestConnectionForm,
} from './instances-db.js';

const form = (overrides: Partial<Record<string, unknown>> = {}) => ({
  name: 'oracle-prod',
  environment: 'production',
  db_type: 'oracle',
  host: '10.17.12.15',
  port: 1521,
  username: 'monquery',
  password: 'secret',
  database_name: 'tpadc',
  description: '',
  ...overrides,
});

const response = (body: unknown, ok = true, status = ok ? 200 : 400) => ({
  ok,
  status,
  json: async () => body,
});

const existingInstance = {
  id: 29,
  name: 'oracle-prod',
  db_type: 'oracle',
  host: '10.17.12.15',
  port: 1521,
  database_name: 'tpadc',
  username: 'monquery',
  health_status: 'unknown',
  health_score: 0,
  status: 'active',
  created_at: '2026-08-10T00:00:00.000Z',
  environment: 'testing',
  description: '',
  hasCredential: true,
  credentialVersion: 1,
};

describe('database instance edit connection validation', () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
    localStorage.removeItem('permissions');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires a password before testing an edited instance', () => {
    expect(validateTestConnectionForm(form({ password: '' }))).toBe('请输入密码');
  });

  it('keeps the entered username in the test payload when the password is changed', () => {
    expect(buildTestConnectionPayload(form({ password: '' }))).toMatchObject({
      username: 'monquery',
      password: '',
    });
  });

  it('copies the existing username while keeping the stored password write-only', () => {
    const page = document.createElement('instances-page') as any;

    page._editInstance(existingInstance);

    expect(page.formData.username).toBe('monquery');
    expect(page.formData.password).toBe('');
  });

  it('renders the add-instance form as inline label-control rows', async () => {
    authFetch.mockResolvedValue(response([]));
    const page = document.createElement('instances-page') as any;
    page.loading = false;
    page._addInstance();
    document.body.append(page);
    await page.updateComplete;
    const editor = page.shadowRoot.querySelector('section[aria-label="资源编辑"]');
    const fields = [...editor.querySelectorAll('.instance-form app-form-field')] as any[];
    expect(editor.querySelectorAll('[role=tab]')).toHaveLength(2);
    expect(editor.querySelector('[role=tabpanel]:not([hidden])')?.id).toBe('resource-edit-panel-basic');
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.every((field) => field.inline)).toBe(true);
  });

  it('maps database authentication failures to a user-facing credential error', () => {
    expect(normalizeConnectionTestMessage('连接失败：ORA-01017: invalid username/password; logon denied'))
      .toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：ORA-28000: the account is locked'))
      .toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：28P01'))
      .toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：[-2501] login rejected'))
      .toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：ER_ACCOUNT_HAS_BEEN_LOCKED'))
      .toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：[-2501] 用户名或密码错误'))
      .toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：ORA-24415: Missing or null username'))
      .toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：ER_ACCESS_DENIED_NO_PASSWORD_ERROR'))
      .toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：请输入用户名'))
      .toBe('请输入用户名');
  });

  it('does not relabel a database privilege error as invalid credentials', () => {
    expect(normalizeConnectionTestMessage('连接失败：Access denied for user to database'))
      .toBe('连接失败：Access denied for user to database');
    expect(normalizeConnectionTestMessage('连接失败：ORA-01045: user MONQUERY lacks CREATE SESSION privilege; logon denied'))
      .toBe('连接失败：ORA-01045: user MONQUERY lacks CREATE SESSION privilege; logon denied');
  });

  it('preserves Oracle driver mode, client load, and multiline port-refused network errors without relabeling them as auth errors (MAX-737)', async () => {
    const thinMode = '连接失败：ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE: Oracle 11g requires Thick mode.';
    const clientLoad = '连接失败：ORACLE_THICK_MODE_UNAVAILABLE: Oracle Instant Client is not available. Details: DPI-1047: /opt/oracle/build-1045/libclntsh.so';
    const invalidMode = '连接失败：ORACLE_DRIVER_MODE_INVALID: Unsupported NODE_ORACLEDB_DRIVER_MODE="thik".';
    const multilinePort1045 = '连接失败：NJS-503: connection to host 203.0.113.15 port 1045 could not be established. (CONNECTION_ID=abc123==)\nconnect ECONNREFUSED 203.0.113.15:1045';
    const port28000 = '连接失败：connect ECONNREFUSED 203.0.113.15:28000';
    const targetService = '连接失败：ORA-12514: TNS:listener does not currently know of service requested';

    expect(normalizeConnectionTestMessage(thinMode)).toBe(thinMode);
    expect(normalizeConnectionTestMessage(clientLoad)).toBe(clientLoad);
    expect(normalizeConnectionTestMessage(invalidMode)).toBe(invalidMode);
    expect(normalizeConnectionTestMessage(multilinePort1045)).toBe(multilinePort1045);
    expect(normalizeConnectionTestMessage(port28000)).toBe(port28000);
    expect(normalizeConnectionTestMessage(targetService)).toBe(targetService);
    expect(normalizeConnectionTestMessage('连接失败：ERROR 1045 (28000): Access denied')).toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：1045')).toBe('用户名或密码错误');

    // Both add/edit and registered-list connection test entries preserve full multiline network errors
    // while continuing to map ORA-01017 to credential failure.
    const page = document.createElement('instances-page') as any;
    page.formData = form({ port: 1045 });
    authFetch.mockResolvedValueOnce(response({ success: false, message: multilinePort1045 }));
    await page._handleTestConnection();
    expect(page.testStatus).toBe('error');
    expect(page.testMessage).toBe(multilinePort1045);

    page.testingInstance = { ...existingInstance, port: 1045 };
    page.testPassword = 'secret';
    authFetch.mockResolvedValueOnce(response({ success: false, message: multilinePort1045 }));
    await page._handleListTestConnection();
    expect(page.listTestStatus).toBe('error');
    expect(page.listTestMessage).toBe(multilinePort1045);

    authFetch.mockResolvedValueOnce(response({ success: false, message: '连接失败：ORA-01017: invalid username/password; logon denied' }));
    await page._handleListTestConnection();
    expect(page.listTestStatus).toBe('error');
    expect(page.listTestMessage).toBe('用户名或密码错误');
  });

  it('preserves real node-oracledb@6.10.0 NJS-518 primary errors containing ORA-01017 or NJS-138 across both connection-test entries (MAX-737 review)', async () => {
    const njs518WithOra01017 =
      '连接失败：NJS-518: cannot connect to Oracle Database. Service "ORA-01017" is not registered with the listener at host 203.0.113.15 port 1522. (CONNECTION_ID=abc123==)';
    const njs518WithNjs138 =
      '连接失败：NJS-518: cannot connect to Oracle Database. Service "NJS-138" is not registered with the listener at host 203.0.113.15 port 1522. (CONNECTION_ID=def456==)';

    expect(normalizeConnectionTestMessage(njs518WithOra01017)).toBe(njs518WithOra01017);
    expect(normalizeConnectionTestMessage(njs518WithNjs138)).toBe(njs518WithNjs138);

    const page = document.createElement('instances-page') as any;
    for (const [serviceName, rawMessage] of [
      ['ORA-01017', njs518WithOra01017],
      ['NJS-138', njs518WithNjs138],
    ] as const) {
      page.formData = form({ database_name: serviceName });
      authFetch.mockResolvedValueOnce(response({ success: false, message: rawMessage }));
      await page._handleTestConnection();
      expect(page.testStatus).toBe('error');
      expect(page.testMessage).toBe(rawMessage);

      page.testingInstance = { ...existingInstance, database_name: serviceName };
      page.testPassword = 'secret';
      authFetch.mockResolvedValueOnce(response({ success: false, message: rawMessage }));
      await page._handleListTestConnection();
      expect(page.listTestStatus).toBe('error');
      expect(page.listTestMessage).toBe(rawMessage);
    }
  });

  it('does not send an edited instance test request when the password is empty', async () => {
    const page = document.createElement('instances-page') as any;
    page._editInstance(existingInstance);

    await page._handleTestConnection();

    expect(authFetch).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('请输入密码', 'warning');
  });

  it('clears a stale success state when a later test is missing its password', async () => {
    const page = document.createElement('instances-page') as any;
    page._editInstance(existingInstance);
    page.testStatus = 'success';
    page.testMessage = '连接成功';
    page.formData = form({ password: '' });

    await page._handleTestConnection();

    expect(page.testStatus).toBe('error');
    expect(page.testMessage).toBe('请输入密码');
    expect(authFetch).not.toHaveBeenCalled();
  });

  it('sends the entered username and normalizes authentication errors', async () => {
    authFetch.mockResolvedValue(response({
      success: false,
      message: '连接失败：ORA-01017: invalid username/password; logon denied',
    }));
    const page = document.createElement('instances-page') as any;
    page.formData = form();

    await page._handleTestConnection();

    const [, request] = authFetch.mock.calls[0];
    expect(JSON.parse(request.body)).toMatchObject({ username: 'monquery', password: 'secret' });
    expect(page.testStatus).toBe('error');
    expect(page.testMessage).toBe('用户名或密码错误');
  });

  it('does not present historical healthy status as a new connection test result', async () => {
    const page = document.createElement('instances-page') as any;
    await page._testConnection({ ...existingInstance, health_status: 'healthy' });
    expect(page.listTestStatus).toBe('idle');
    expect(page.listTestMessage).toBe('');
    expect(page.showTestDialog).toBe(true);
    expect(authFetch).not.toHaveBeenCalled();
  });

  it('does not trust a stale healthy status when the instance has no credential', async () => {
    authFetch.mockResolvedValue(response({}, false, 404));
    const page = document.createElement('instances-page') as any;
    await page._testConnection({
      ...existingInstance,
      health_status: 'healthy',
      hasCredential: false,
    });

    expect(page.listTestStatus).toBe('idle');
    expect(page.listTestMessage).toBe('');
    expect(page.showTestDialog).toBe(true);
    expect(authFetch).not.toHaveBeenCalled();
  });

  it('uses a routable host placeholder without localhost and explains target policy rejections while preserving input', async () => {
    authFetch.mockResolvedValue(response([]));
    const page = document.createElement('instances-page') as any;
    page.loading = false;
    page._addInstance();
    document.body.append(page);
    await page.updateComplete;

    const hostInput = page.shadowRoot.querySelector('input[name="host"]') as HTMLInputElement;
    expect(hostInput.placeholder).not.toMatch(/localhost/i);
    expect(hostInput.placeholder).toContain('192.168.1.100');

    expect(normalizeConnectionTestMessage('连接失败：DB_TARGET_ADDRESS_DENIED')).toContain('不允许连接回环地址');
    expect(normalizeConnectionTestMessage('DB_TARGET_INVALID_HOST')).toContain('不允许使用 localhost');

    page.formData = form({ host: '127.0.0.1' });
    authFetch.mockResolvedValueOnce(response({ error: 'DB_TARGET_ADDRESS_DENIED' }, false, 400));
    await page._handleSubmit(false);
    await page.updateComplete;

    expect(page.saveError).toContain('不允许连接回环地址');
    expect(page.saveError).toContain('可路由的内网或公网数据库 IP');
    expect(page.formData.host).toBe('127.0.0.1');
    expect(page.showAddDialog).toBe(true);
  });
});
