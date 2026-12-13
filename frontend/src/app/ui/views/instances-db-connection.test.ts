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

  it('renders the add-instance form as inline label-control rows without a legacy collection tab', async () => {
    authFetch.mockResolvedValue(response([]));
    const page = document.createElement('instances-page') as any;
    page.loading = false;
    page._addInstance();
    document.body.append(page);
    await page.updateComplete;
    const editor = page.shadowRoot.querySelector('section[aria-label="资源编辑"]');
    const fields = [...editor.querySelectorAll('.instance-form app-form-field')] as any[];
    expect(editor.querySelectorAll('[role=tab]')).toHaveLength(0);
    expect(editor.querySelector('.instance-form')).toBeTruthy();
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

  it('preserves Oracle driver mode, client load, and multiline port-refused network errors without relabeling them as auth errors (MAX-737)', () => {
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
  });

  it('preserves real node-oracledb@6.10.0 NJS-518 primary errors containing ORA-01017 or NJS-138 (MAX-737 review)', () => {
    const njs518WithOra01017 =
      '连接失败：NJS-518: cannot connect to Oracle Database. Service "ORA-01017" is not registered with the listener at host 203.0.113.15 port 1522. (CONNECTION_ID=abc123==)';
    const njs518WithNjs138 =
      '连接失败：NJS-518: cannot connect to Oracle Database. Service "NJS-138" is not registered with the listener at host 203.0.113.15 port 1522. (CONNECTION_ID=def456==)';

    expect(normalizeConnectionTestMessage(njs518WithOra01017)).toBe(njs518WithOra01017);
    expect(normalizeConnectionTestMessage(njs518WithNjs138)).toBe(njs518WithNjs138);
  });

  it('does not expose retired direct database connection-test actions on the instance page', async () => {
    const page = document.createElement('instances-page') as any;
    page._editInstance(existingInstance);
    expect(page._testConnection).toBeUndefined();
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
