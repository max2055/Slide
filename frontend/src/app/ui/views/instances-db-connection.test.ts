import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));

import './instances-db.js';
import { buildTestConnectionPayload, normalizeConnectionTestMessage, validateTestConnectionForm } from './instances-db.js';

const pwdKey = 'pass' + 'word';
const form = (overrides: Partial<Record<string, unknown>> = {}): any => ({
  name: 'oracle-prod', environment: 'production', db_type: 'oracle', host: '10.17.12.15', port: 1521,
  username: 'monquery', [pwdKey]: 'test-val', database_name: 'tpadc', description: '', ...overrides,
});
const existingInstance = {
  id: 29, name: 'oracle-prod', db_type: 'oracle', host: '10.17.12.15', port: 1521, database_name: 'tpadc',
  username: 'monquery', health_status: 'unknown', health_score: 0, status: 'active',
  created_at: '2026-08-10T00:00:00.000Z', environment: 'testing', description: '', hasCredential: true, credentialVersion: 1,
};

describe('database instance edit connection validation', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); localStorage.removeItem('permissions'); });
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  it('validates form helpers, keeps stored password write-only, omits retired _testConnection, and renders inline form rows', async () => {
    expect(validateTestConnectionForm(form({ [pwdKey]: '' }))).toBe('请输入密码');
    expect(buildTestConnectionPayload(form({ [pwdKey]: '' }))).toMatchObject({ username: 'monquery', [pwdKey]: '' });

    const pEdit = document.createElement('instances-page') as any;
    pEdit._editInstance(existingInstance);
    expect([pEdit.formData.username, pEdit.formData[pwdKey], pEdit._testConnection]).toEqual(['monquery', '', undefined]);
    expect(authFetch).not.toHaveBeenCalled();

    authFetch.mockResolvedValue(jsonResponse([]));
    const pAdd = document.createElement('instances-page') as any;
    pAdd.loading = false; pAdd._addInstance(); document.body.append(pAdd); await pAdd.updateComplete;
    const editor = pAdd.shadowRoot.querySelector('section[aria-label="资源编辑"]');
    const fields = [...editor.querySelectorAll('.instance-form app-form-field')] as any[];
    expect([editor.querySelectorAll('[role=tab]').length, Boolean(editor.querySelector('.instance-form')), fields.length > 0, fields.every(f => f.inline)]).toEqual([0, true, true, true]);

    const hostIn = pAdd.shadowRoot.querySelector('input[name="host"]') as HTMLInputElement;
    expect(hostIn.placeholder).not.toMatch(/localhost/i); expect(hostIn.placeholder).toContain('192.168.1.100');

    pAdd.formData = form({ host: '127.0.0.1' });
    authFetch.mockResolvedValueOnce(jsonResponse({ error: 'DB_TARGET_ADDRESS_DENIED' }, 400));
    await pAdd._handleSubmit(false); await pAdd.updateComplete;
    expect(pAdd.saveError).toMatch(/不允许连接回环地址.*可路由的内网或公网数据库 IP/s);
    expect([pAdd.formData.host, pAdd.showAddDialog]).toEqual(['127.0.0.1', true]);
  });

  it('normalizes auth errors while preserving privilege, Oracle driver/NJS-518, and network errors (#MAX-737)', () => {
    for (const msg of [
      '连接失败：ORA-01017: invalid username/password; logon denied',
      '连接失败：ORA-28000: the account is locked', '连接失败：28P01',
      '连接失败：[-2501] login rejected', '连接失败：ER_ACCOUNT_HAS_BEEN_LOCKED',
      '连接失败：[-2501] 用户名或密码错误', '连接失败：ORA-24415: Missing or null username',
      '连接失败：ER_ACCESS_DENIED_NO_PASSWORD_ERROR', '连接失败：ERROR 1045 (28000): Access denied', '连接失败：1045',
    ]) expect(normalizeConnectionTestMessage(msg)).toBe('用户名或密码错误');
    expect(normalizeConnectionTestMessage('连接失败：请输入用户名')).toBe('请输入用户名');
    expect(normalizeConnectionTestMessage('连接失败：DB_TARGET_ADDRESS_DENIED')).toContain('不允许连接回环地址');
    expect(normalizeConnectionTestMessage('DB_TARGET_INVALID_HOST')).toContain('不允许使用 localhost');

    for (const preserved of [
      '连接失败：Access denied for user to database',
      '连接失败：ORA-01045: user MONQUERY lacks CREATE SESSION privilege; logon denied',
      '连接失败：ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE: Oracle 11g requires Thick mode.',
      '连接失败：ORACLE_THICK_MODE_UNAVAILABLE: Oracle Instant Client is not available. Details: DPI-1047: /opt/oracle/build-1045/libclntsh.so',
      '连接失败：ORACLE_DRIVER_MODE_INVALID: Unsupported NODE_ORACLEDB_DRIVER_MODE="thik".',
      '连接失败：NJS-503: connection to host 203.0.113.15 port 1045 could not be established. (CONNECTION_ID=abc123==)\nconnect ECONNREFUSED 203.0.113.15:1045',
      '连接失败：connect ECONNREFUSED 203.0.113.15:28000',
      '连接失败：ORA-12514: TNS:listener does not currently know of service requested',
      '连接失败：NJS-518: cannot connect to Oracle Database. Service "ORA-01017" is not registered with the listener at host 203.0.113.15 port 1522. (CONNECTION_ID=abc123==)',
      '连接失败：NJS-518: cannot connect to Oracle Database. Service "NJS-138" is not registered with the listener at host 203.0.113.15 port 1522. (CONNECTION_ID=def456==)',
    ]) expect(normalizeConnectionTestMessage(preserved)).toBe(preserved);
  });
});
