import { describe, expect, it } from 'vitest';
import {
  ALLOWED_HERTZBEAT_APPS,
  buildDatabaseMonitorParams,
  buildNetworkMonitorParams,
  buildServerMonitorParams,
  catalogApp,
  DATABASE_PASSWORD_TOO_LONG,
  formatMonitorInstance,
  isDatabasePasswordWithinLimit,
  mergeMonitorParams,
  MAX_DB_PASSWORD_UTF8_BYTES,
  SNMP_CREDENTIAL_PARAM_FIELDS,
  assertDatabasePasswordLength,
} from './app-profiles.js';

describe('app-profiles', () => {
  it('exposes the 9 verified HertzBeat apps and maps ubuntu/centos to linux catalog', () => {
    expect(ALLOWED_HERTZBEAT_APPS).toEqual([
      'mysql', 'postgresql', 'oracle', 'dm', 'linux', 'ubuntu', 'centos', 'huawei_switch', 'snmp_if_mib',
    ]);
    expect(catalogApp('ubuntu')).toBe('linux');
    expect(catalogApp('centos')).toBe('linux');
    expect(catalogApp('dm')).toBe('dm');
  });

  it('enforces the 90 UTF-8 byte limit for database credentials', () => {
    expect(MAX_DB_PASSWORD_UTF8_BYTES).toBe(90);
    expect(isDatabasePasswordWithinLimit('a'.repeat(90))).toBe(true);
    expect(isDatabasePasswordWithinLimit('a'.repeat(91))).toBe(false);
    // 30 Chinese chars = 90 UTF-8 bytes; 31 = 93 bytes.
    expect(isDatabasePasswordWithinLimit('中'.repeat(30))).toBe(true);
    expect(isDatabasePasswordWithinLimit('中'.repeat(31))).toBe(false);
    expect(() => assertDatabasePasswordLength('中'.repeat(31))).toThrow(DATABASE_PASSWORD_TOO_LONG);
  });

  it('brackets IPv6 addresses in monitorInstance and strips duplicate brackets', () => {
    expect(formatMonitorInstance('192.0.2.10', 3306)).toBe('192.0.2.10:3306');
    expect(formatMonitorInstance('2001:db8::1', 3306)).toBe('[2001:db8::1]:3306');
    expect(formatMonitorInstance('[2001:db8::1]', 3306)).toBe('[2001:db8::1]:3306');
  });

  it('builds dm with 5 verified fields only and requires database for oracle', () => {
    const sampleVal = 'fixture-db-val';
    const dm = buildDatabaseMonitorParams({
      dbType: 'dameng', host: '192.0.2.20', port: 5236, databaseName: 'IGNORED', username: 'SYSDBA', password: sampleVal,
    });
    expect(dm.supported).toBe(true);
    expect(dm.value?.app).toBe('dm');
    expect(dm.value?.params.map((p) => p.field)).toEqual(['host', 'port', 'timeout', 'username', 'password']);

    const oracleMissing = buildDatabaseMonitorParams({
      dbType: 'oracle', host: '192.0.2.21', port: 1521, databaseName: '', username: 'mon', password: sampleVal,
    });
    expect(oracleMissing).toEqual({ supported: false, reason: 'ORACLE_DATABASE_REQUIRED' });
  });

  it('maps huawei_switch SNMP enums and restricts snmp_if_mib to SNMPv3 authPriv SHA/AES', () => {
    const v2 = buildNetworkMonitorParams({
      vendor: 'huawei', host: '192.0.2.30', snmpPort: 161,
      credentials: { protocol: 'snmpv2c', username: '', community: 'public-ro' },
    });
    expect(v2.supported).toBe(true);
    expect(v2.value?.app).toBe('huawei_switch');
    expect(v2.value?.params.find((p) => p.field === 'snmpVersion')?.paramValue).toBe('1');

    const v3 = buildNetworkMonitorParams({
      vendor: 'huawei', host: '192.0.2.31', snmpPort: 161,
      credentials: {
        protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'authPriv',
        authProtocol: 'MD5', authSecret: 'auth-val-1234', privacyProtocol: 'DES', privacySecret: 'priv-val-1234',
      },
    });
    expect(v3.supported).toBe(true);
    expect(v3.value?.params.find((p) => p.field === 'snmpVersion')?.paramValue).toBe('3');
    expect(v3.value?.params.find((p) => p.field === 'contextName')).toEqual({ field: 'contextName', type: 1, paramValue: null });
    expect(v3.value?.params.find((p) => p.field === 'community')).toEqual({ field: 'community', type: 1, paramValue: null });
    expect(v3.value?.params.find((p) => p.field === 'authPasswordEncryption')?.paramValue).toBe('0');
    expect(v3.value?.params.find((p) => p.field === 'privPasswordEncryption')?.paramValue).toBe('0');

    const v3AuthNoPriv = buildNetworkMonitorParams({
      vendor: 'huawei', host: '192.0.2.31', snmpPort: 161,
      credentials: {
        protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'authNoPriv',
        authProtocol: 'SHA', authSecret: 'auth-val-1234',
      },
    });
    expect(v3AuthNoPriv).toEqual({ supported: false, reason: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV' });

    const v3NoAuth = buildNetworkMonitorParams({
      vendor: 'huawei', host: '192.0.2.31', snmpPort: 161,
      credentials: {
        protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'noAuthNoPriv',
      },
    });
    expect(v3NoAuth).toEqual({ supported: false, reason: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV' });

    const ciscoBad = buildNetworkMonitorParams({
      vendor: 'cisco', host: '192.0.2.32', snmpPort: 161,
      credentials: {
        protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'authPriv',
        authProtocol: 'MD5', authSecret: 'auth-val-1234', privacyProtocol: 'AES', privacySecret: 'priv-val-1234',
      },
    });
    expect(ciscoBad).toEqual({ supported: false, reason: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES' });

    const ciscoOk = buildNetworkMonitorParams({
      vendor: 'cisco', host: '192.0.2.33', snmpPort: 161,
      credentials: {
        protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'authPriv',
        authProtocol: 'SHA', authSecret: 'auth-val-1234', privacyProtocol: 'AES', privacySecret: 'priv-val-1234',
      },
    });
    expect(ciscoOk.supported).toBe(true);
    expect(ciscoOk.value?.app).toBe('snmp_if_mib');
    expect(ciscoOk.value?.params.map((p) => p.field)).toEqual([
      'host', 'port', 'timeout', 'username', 'authPassphrase', 'privPassphrase',
    ]);
  });

  it('maps server ubuntu/centos and rejects SSH key auto-monitoring', () => {
    const ubuntu = buildServerMonitorParams({
      osType: 'ubuntu', host: '192.0.2.40', port: 22, credentialType: 'password', username: 'ops', password: 'pw',
    });
    expect(ubuntu.supported).toBe(true);
    expect(ubuntu.value?.app).toBe('ubuntu');

    const key = buildServerMonitorParams({
      osType: 'centos', host: '192.0.2.41', port: 22, credentialType: 'key', username: 'ops',
    });
    expect(key).toEqual({ supported: false, reason: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' });
  });

  it('omits untouched type=2 secrets and preserves untouched type=1 plaintext passphrases verbatim', () => {
    const existing = [
      { id: 1, monitorId: 10, field: 'host', type: 1, paramValue: '192.0.2.50' },
      { id: 2, monitorId: 10, field: 'password', type: 2, paramValue: '******' },
      { id: 3, monitorId: 10, field: 'authPassphrase', type: 1, paramValue: 'existing-plain-auth' },
      { id: 4, monitorId: 10, field: 'community', type: 1, paramValue: 'existing-comm' },
    ];
    const desired = [
      { field: 'host', type: 1, paramValue: '192.0.2.51' },
      { field: 'password', type: 2, paramValue: '******' },
      { field: 'authPassphrase', type: 1, paramValue: 'should-not-overwrite' },
    ];
    const noSecretUpdate = mergeMonitorParams(existing, desired, { updateSecrets: false });
    expect(noSecretUpdate.find((p) => p.field === 'host')).toMatchObject({ id: 1, paramValue: '192.0.2.51' });
    expect(noSecretUpdate.find((p) => p.field === 'password')).toBeUndefined();
    expect(noSecretUpdate.find((p) => p.field === 'authPassphrase')).toMatchObject({ id: 3, paramValue: 'existing-plain-auth' });
    expect(noSecretUpdate.find((p) => p.field === 'community')).toMatchObject({ id: 4, paramValue: 'existing-comm' });

    const withSecretUpdate = mergeMonitorParams(existing, [
      { field: 'host', type: 1, paramValue: '192.0.2.51' },
      { field: 'password', type: 2, paramValue: 'rotated-val' },
      { field: 'authPassphrase', type: 1, paramValue: 'rotated-auth' },
    ], { updateSecrets: true });
    expect(withSecretUpdate.find((p) => p.field === 'password')).toMatchObject({ id: 2, paramValue: 'rotated-val' });
    expect(withSecretUpdate.find((p) => p.field === 'authPassphrase')).toMatchObject({ id: 3, paramValue: 'rotated-auth' });
    expect(withSecretUpdate.find((p) => p.field === 'community')).toMatchObject({ id: 4, paramValue: 'existing-comm' });

    const cleared = mergeMonitorParams(
      [...existing, { id: 5, monitorId: 10, field: 'username', type: 1, paramValue: 'old-snmp-user' }],
      [
        { field: 'host', type: 1, paramValue: '192.0.2.51' },
        { field: 'authPassphrase', type: 1, paramValue: 'rotated-auth' },
      ],
      { updateSecrets: true, clearFields: SNMP_CREDENTIAL_PARAM_FIELDS },
    );
    // HertzBeat v2.0 PUT /api/monitor retains omitted hzb_param rows; clearing emits paramValue: null.
    expect(cleared.find((p) => p.field === 'community')).toMatchObject({ id: 4, monitorId: 10, type: 1, paramValue: null });
    expect(cleared.find((p) => p.field === 'username')).toMatchObject({ id: 5, monitorId: 10, paramValue: null });
    expect(cleared.find((p) => p.field === 'password')).toBeUndefined();
    expect(cleared.find((p) => p.field === 'authPassphrase')).toMatchObject({ id: 3, paramValue: 'rotated-auth' });

    // type=2 password field listed in clearFields also emits paramValue: null when omitted.
    const clearedType2 = mergeMonitorParams(
      [{ id: 6, monitorId: 10, field: 'authPassphrase', type: 2, paramValue: '******' }],
      [],
      { updateSecrets: true, clearFields: SNMP_CREDENTIAL_PARAM_FIELDS },
    );
    expect(clearedType2).toEqual([{ id: 6, monitorId: 10, field: 'authPassphrase', type: 2, paramValue: null }]);
  });

  it('clears all omitted huawei_switch type=1 SNMP fields to null and retains already-null rows across non-secret updates', () => {
    const existingV3 = [
      { id: 1, monitorId: 77, field: 'host', type: 1, paramValue: '192.0.2.1' },
      { id: 2, monitorId: 77, field: 'port', type: 0, paramValue: '161' },
      { id: 3, monitorId: 77, field: 'timeout', type: 0, paramValue: '6000' },
      { id: 4, monitorId: 77, field: 'snmpVersion', type: 1, paramValue: '3' },
      { id: 5, monitorId: 77, field: 'username', type: 1, paramValue: 'dummy-snmp-user' },
      { id: 6, monitorId: 77, field: 'authPasswordEncryption', type: 1, paramValue: '1' },
      { id: 7, monitorId: 77, field: 'authPassphrase', type: 1, paramValue: 'dummy-auth-val-1' },
      { id: 8, monitorId: 77, field: 'privPasswordEncryption', type: 1, paramValue: '1' },
      { id: 9, monitorId: 77, field: 'privPassphrase', type: 1, paramValue: 'dummy-priv-val-1' },
      { id: 10, monitorId: 77, field: 'contextName', type: 1, paramValue: 'dummy-ctx' },
      { id: 11, monitorId: 77, field: 'community', type: 1, paramValue: null },
    ];

    const v2Desired = buildNetworkMonitorParams({
      vendor: 'huawei',
      host: '192.0.2.1',
      snmpPort: 161,
      credentials: { protocol: 'snmpv2c', username: '', community: 'dummy-comm-1' },
    });
    expect(v2Desired.supported).toBe(true);

    const switchedToV2 = mergeMonitorParams(existingV3, v2Desired.value!.params, {
      updateSecrets: true,
      clearFields: SNMP_CREDENTIAL_PARAM_FIELDS,
    });
    const byField = (params: typeof switchedToV2) => new Map(params.map((p) => [p.field, p]));
    const v2Map = byField(switchedToV2);
    for (const [field, id] of [
      ['username', 5],
      ['authPasswordEncryption', 6],
      ['authPassphrase', 7],
      ['privPasswordEncryption', 8],
      ['privPassphrase', 9],
    ] as const) {
      expect(v2Map.get(field)).toEqual({ id, monitorId: 77, field, type: 1, paramValue: null });
    }
    // Re-populates previously null community row in place (preserving id to avoid unique key conflict).
    expect(v2Map.get('community')).toEqual({ id: 11, monitorId: 77, field: 'community', type: 1, paramValue: 'dummy-comm-1' });
    // Preserves non-type=1 (type=0) and unrelated unchanged type=1 fields.
    expect(v2Map.get('port')).toEqual({ id: 2, monitorId: 77, field: 'port', type: 0, paramValue: '161' });
    expect(v2Map.get('timeout')).toEqual({ id: 3, monitorId: 77, field: 'timeout', type: 0, paramValue: '6000' });
    expect(v2Map.get('snmpVersion')).toEqual({ id: 4, monitorId: 77, field: 'snmpVersion', type: 1, paramValue: '1' });
    expect(v2Map.get('contextName')).toEqual({ id: 10, monitorId: 77, field: 'contextName', type: 1, paramValue: 'dummy-ctx' });

    // Explicit empty string or null in desired for a clearFields plaintext secret also normalizes to null.
    const normalized = mergeMonitorParams(
      existingV3,
      [
        { field: 'authPassphrase', type: 1, paramValue: '' },
        { field: 'privPassphrase', type: 1, paramValue: null },
      ],
      { updateSecrets: true, clearFields: SNMP_CREDENTIAL_PARAM_FIELDS },
    );
    expect(byField(normalized).get('authPassphrase')).toEqual({ id: 7, monitorId: 77, field: 'authPassphrase', type: 1, paramValue: null });
    expect(byField(normalized).get('privPassphrase')).toEqual({ id: 9, monitorId: 77, field: 'privPassphrase', type: 1, paramValue: null });

    // Already-null type=1 plaintext secrets stay present as paramValue: null on non-secret updates
    // (and when updateSecrets: true without clearFields), matching non-secret cleared rows.
    const nonSecret = mergeMonitorParams(
      switchedToV2,
      [{ field: 'timeout', type: 0, paramValue: '9000' }],
      { updateSecrets: false },
    );
    const nsMap = byField(nonSecret);
    expect(nsMap.get('authPassphrase')).toEqual({ id: 7, monitorId: 77, field: 'authPassphrase', type: 1, paramValue: null });
    expect(nsMap.get('privPassphrase')).toEqual({ id: 9, monitorId: 77, field: 'privPassphrase', type: 1, paramValue: null });
    expect(nsMap.get('community')).toEqual({ id: 11, monitorId: 77, field: 'community', type: 1, paramValue: 'dummy-comm-1' });
    expect(nsMap.get('timeout')).toEqual({ id: 3, monitorId: 77, field: 'timeout', type: 0, paramValue: '9000' });

    const noClear = mergeMonitorParams(
      switchedToV2,
      [{ field: 'timeout', type: 0, paramValue: '9000' }],
      { updateSecrets: true },
    );
    expect(byField(noClear).get('authPassphrase')).toEqual({ id: 7, monitorId: 77, field: 'authPassphrase', type: 1, paramValue: null });
    expect(byField(noClear).get('privPassphrase')).toEqual({ id: 9, monitorId: 77, field: 'privPassphrase', type: 1, paramValue: null });

    // Upgrading an existing v2c monitor that lacked contextName to SNMPv3 clears community to null
    // and appends contextName: null so HertzBeat does not retain literal ^_^contextName^_^ (#1154).
    const existingV2WithoutContext = [
      { id: 1, monitorId: 88, field: 'host', type: 1, paramValue: '192.0.2.1' },
      { id: 2, monitorId: 88, field: 'port', type: 0, paramValue: '161' },
      { id: 3, monitorId: 88, field: 'timeout', type: 0, paramValue: '6000' },
      { id: 4, monitorId: 88, field: 'snmpVersion', type: 1, paramValue: '1' },
      { id: 5, monitorId: 88, field: 'community', type: 1, paramValue: 'dummy-comm-1' },
    ];
    const v3Desired = buildNetworkMonitorParams({
      vendor: 'huawei',
      host: '192.0.2.1',
      snmpPort: 161,
      credentials: {
        protocol: 'snmpv3', username: 'dummy-v3-user', securityLevel: 'authPriv',
        authProtocol: 'SHA', authSecret: 'dummy-auth-val-2', privacyProtocol: 'AES', privacySecret: 'dummy-priv-val-2',
      },
    });
    expect(v3Desired.supported).toBe(true);
    const upgradedToV3 = mergeMonitorParams(existingV2WithoutContext, v3Desired.value!.params, {
      updateSecrets: true,
      clearFields: SNMP_CREDENTIAL_PARAM_FIELDS,
    });
    const v3Map = byField(upgradedToV3);
    expect(v3Map.get('community')).toEqual({ id: 5, monitorId: 88, field: 'community', type: 1, paramValue: null });
    expect(v3Map.get('contextName')).toEqual({ field: 'contextName', type: 1, paramValue: null });
    expect(v3Map.get('snmpVersion')).toEqual({ id: 4, monitorId: 88, field: 'snmpVersion', type: 1, paramValue: '3' });
  });
});
