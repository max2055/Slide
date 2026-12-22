import { describe, expect, it } from 'vitest';
import {
  ALLOWED_HERTZBEAT_APPS,
  buildDatabaseMonitorParams,
  buildNetworkMonitorParams,
  buildServerMonitorParams,
  catalogApp,
  DATABASE_PASSWORD_TOO_LONG,
  DEFAULT_ONLY_MONITOR_PARAM_FIELDS,
  extractAdoptableMonitorInfo,
  formatMonitorInstance,
  isDatabasePasswordWithinLimit,
  mergeMonitorParams,
  MAX_DB_PASSWORD_UTF8_BYTES,
  rewriteJdbcUrlTarget,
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
    // Collector tuning defaults (timeout) are preserved verbatim while Slide-owned fields (host) update.
    const nonSecret = mergeMonitorParams(
      switchedToV2,
      [
        { field: 'host', type: 1, paramValue: '192.0.2.9' },
        { field: 'timeout', type: 0, paramValue: '9000' },
      ],
      { updateSecrets: false },
    );
    const nsMap = byField(nonSecret);
    expect(nsMap.get('authPassphrase')).toEqual({ id: 7, monitorId: 77, field: 'authPassphrase', type: 1, paramValue: null });
    expect(nsMap.get('privPassphrase')).toEqual({ id: 9, monitorId: 77, field: 'privPassphrase', type: 1, paramValue: null });
    expect(nsMap.get('community')).toEqual({ id: 11, monitorId: 77, field: 'community', type: 1, paramValue: 'dummy-comm-1' });
    expect(nsMap.get('host')).toEqual({ id: 1, monitorId: 77, field: 'host', type: 1, paramValue: '192.0.2.9' });
    expect(nsMap.get('timeout')).toEqual({ id: 3, monitorId: 77, field: 'timeout', type: 0, paramValue: '6000' });

    const noClear = mergeMonitorParams(
      switchedToV2,
      [{ field: 'host', type: 1, paramValue: '192.0.2.9' }],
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

  it('preserves remote collector tuning params verbatim on update and only backfills missing defaults (#1265)', () => {
    const existing = [
      { id: 1, monitorId: 50, field: 'host', type: 1, paramValue: '192.0.2.10' },
      { id: 2, monitorId: 50, field: 'port', type: 0, paramValue: '3306' },
      { id: 3, monitorId: 50, field: 'timeout', type: 0, paramValue: '15000' },
      { id: 4, monitorId: 50, field: 'enableSshTunnel', type: 1, paramValue: 'true' },
      { id: 5, monitorId: 50, field: 'reuseConnection', type: 1, paramValue: 'false' },
      { id: 6, monitorId: 50, field: 'useProxy', type: 1, paramValue: 'true' },
      { id: 7, monitorId: 50, field: 'sshTunnelHost', type: 1, paramValue: '192.0.2.254' },
      { id: 8, monitorId: 50, field: 'password', type: 2, paramValue: '******' },
    ];
    const desired = [
      { field: 'host', type: 1, paramValue: '192.0.2.10' },
      { field: 'port', type: 0, paramValue: '3306' },
      { field: 'timeout', type: 0, paramValue: '6000' },
      { field: 'enableSshTunnel', type: 1, paramValue: 'false' },
      { field: 'sshShareConnection', type: 1, paramValue: 'false' }, // missing remotely -> backfilled
      { field: 'reuseConnection', type: 1, paramValue: 'true' },
      { field: 'useProxy', type: 1, paramValue: 'false' },
      { field: 'password', type: 2, paramValue: 'rotated-secret' },
    ];

    const merged = mergeMonitorParams(existing, desired, { updateSecrets: true });
    const byField = new Map(merged.map((p) => [p.field, p]));
    expect(byField.get('timeout')).toEqual({ id: 3, monitorId: 50, field: 'timeout', type: 0, paramValue: '15000' });
    expect(byField.get('enableSshTunnel')).toEqual({ id: 4, monitorId: 50, field: 'enableSshTunnel', type: 1, paramValue: 'true' });
    expect(byField.get('reuseConnection')).toEqual({ id: 5, monitorId: 50, field: 'reuseConnection', type: 1, paramValue: 'false' });
    expect(byField.get('useProxy')).toEqual({ id: 6, monitorId: 50, field: 'useProxy', type: 1, paramValue: 'true' });
    expect(byField.get('sshTunnelHost')).toEqual({ id: 7, monitorId: 50, field: 'sshTunnelHost', type: 1, paramValue: '192.0.2.254' });
    expect(byField.get('password')).toEqual({ id: 8, monitorId: 50, field: 'password', type: 2, paramValue: 'rotated-secret' });
    // Missing collector default is backfilled cleanly.
    expect(byField.get('sshShareConnection')).toEqual({ field: 'sshShareConnection', type: 1, paramValue: 'false' });

    // Custom preserveExistingFields also protects PostgreSQL remote database when Slide database_name is empty.
    const pgExisting = [
      { id: 1, monitorId: 51, field: 'host', type: 1, paramValue: '192.0.2.15' },
      { id: 2, monitorId: 51, field: 'port', type: 0, paramValue: '5432' },
      { id: 3, monitorId: 51, field: 'database', type: 1, paramValue: 'orders_prod' },
      { id: 4, monitorId: 51, field: 'url', type: 1, paramValue: 'jdbc:postgresql://192.0.2.15:5432/orders_prod?sslmode=require' },
    ];
    const pgDesired = buildDatabaseMonitorParams({
      dbType: 'postgresql', host: '192.0.2.15', port: 5432, databaseName: '', username: 'mon', password: 'new-val',
    });
    expect(pgDesired.supported).toBe(true);
    const pgMerged = mergeMonitorParams(pgExisting, pgDesired.value!.params, {
      updateSecrets: true,
      preserveExistingFields: new Set([...DEFAULT_ONLY_MONITOR_PARAM_FIELDS, 'database']),
    });
    const pgByField = new Map(pgMerged.map((p) => [p.field, p]));
    expect(pgByField.get('database')).toEqual({ id: 3, monitorId: 51, field: 'database', type: 1, paramValue: 'orders_prod' });
    expect(pgByField.get('url')).toEqual({ id: 4, monitorId: 51, field: 'url', type: 1, paramValue: 'jdbc:postgresql://192.0.2.15:5432/orders_prod?sslmode=require' });
  });

  it('preserves custom MySQL/Oracle/PG/DM JDBC URLs on unchanged target and rewrites only host/port on override change (#1265)', () => {
    const customMysqlUrl = 'jdbc:mysql://192.0.2.10:3306/appdb?useSSL=true&requireSSL=true&serverTimezone=UTC';
    const mysqlExisting = [
      { id: 1, monitorId: 60, field: 'host', type: 1, paramValue: '192.0.2.10' },
      { id: 2, monitorId: 60, field: 'port', type: 0, paramValue: '3306' },
      { id: 3, monitorId: 60, field: 'database', type: 1, paramValue: 'appdb' },
      { id: 4, monitorId: 60, field: 'url', type: 1, paramValue: customMysqlUrl },
      { id: 5, monitorId: 60, field: 'password', type: 2, paramValue: '******' },
    ];
    const mysqlPwOnly = buildDatabaseMonitorParams({
      dbType: 'mysql', host: '192.0.2.10', port: 3306, databaseName: 'appdb', username: 'mon', password: 'new-pw',
    });
    expect(mysqlPwOnly.supported).toBe(true);
    const mysqlPreserved = mergeMonitorParams(mysqlExisting, mysqlPwOnly.value!.params, { updateSecrets: true });
    expect(mysqlPreserved.find((p) => p.field === 'url')).toEqual({
      id: 4, monitorId: 60, field: 'url', type: 1, paramValue: customMysqlUrl,
    });

    // Changing monitor host & port override rewrites ONLY host:port while preserving SSL/TLS query params.
    const mysqlMoved = buildDatabaseMonitorParams({
      dbType: 'mysql', host: 'host.docker.internal', port: 13306, databaseName: 'appdb', username: 'mon',
    });
    const mysqlRewritten = mergeMonitorParams(mysqlExisting, mysqlMoved.value!.params, { updateSecrets: false });
    expect(mysqlRewritten.find((p) => p.field === 'url')).toEqual({
      id: 4, monitorId: 60, field: 'url', type: 1,
      paramValue: 'jdbc:mysql://host.docker.internal:13306/appdb?useSSL=true&requireSSL=true&serverTimezone=UTC',
    });

    // Oracle SID format preserved verbatim on password-only update and keeps SID format when host/port override changes.
    const oracleSidUrl = 'jdbc:oracle:thin:@192.0.2.20:1521:ORCL';
    const oracleExisting = [
      { id: 1, monitorId: 61, field: 'host', type: 1, paramValue: '192.0.2.20' },
      { id: 2, monitorId: 61, field: 'port', type: 0, paramValue: '1521' },
      { id: 3, monitorId: 61, field: 'database', type: 1, paramValue: 'ORCL' },
      { id: 4, monitorId: 61, field: 'url', type: 1, paramValue: oracleSidUrl },
      { id: 5, monitorId: 61, field: 'password', type: 2, paramValue: '******' },
    ];
    const oraclePwOnly = buildDatabaseMonitorParams({
      dbType: 'oracle', host: '192.0.2.20', port: 1521, databaseName: 'ORCL', username: 'mon', password: 'new-pw',
    });
    const oraclePreserved = mergeMonitorParams(oracleExisting, oraclePwOnly.value!.params, { updateSecrets: true });
    expect(oraclePreserved.find((p) => p.field === 'url')?.paramValue).toBe(oracleSidUrl);

    const oracleMoved = buildDatabaseMonitorParams({
      dbType: 'oracle', host: 'host.docker.internal', port: 11521, databaseName: 'ORCL', username: 'mon',
    });
    const oracleRewritten = mergeMonitorParams(oracleExisting, oracleMoved.value!.params, { updateSecrets: false });
    expect(oracleRewritten.find((p) => p.field === 'url')?.paramValue).toBe('jdbc:oracle:thin:@host.docker.internal:11521:ORCL');

    // Direct helper checks for Service Name + query, PG/DM, IPv6, and exotic URLs (never corrupting creds/TNS/multi-host).
    expect(rewriteJdbcUrlTarget(
      'jdbc:oracle:thin:@//192.0.2.20:1521/orclpdb1?oracle.net.CONNECT_TIMEOUT=10000',
      { host: 'host.docker.internal', port: '11521' },
    )).toBe('jdbc:oracle:thin:@//host.docker.internal:11521/orclpdb1?oracle.net.CONNECT_TIMEOUT=10000');
    expect(rewriteJdbcUrlTarget(
      'jdbc:postgresql://192.0.2.30:5432/appdb?sslmode=verify-full',
      { host: '2001:db8::2', port: '15432' },
    )).toBe('jdbc:postgresql://[2001:db8::2]:15432/appdb?sslmode=verify-full');
    expect(rewriteJdbcUrlTarget(
      'jdbc:dm://192.0.2.40:5236?loginEncrypt=true',
      { host: 'host.docker.internal', port: '15236' },
    )).toBe('jdbc:dm://host.docker.internal:15236?loginEncrypt=true');
    expect(rewriteJdbcUrlTarget(
      'jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=192.0.2.20)(PORT=1521))(CONNECT_DATA=(SID=ORCL)))',
      { host: 'host.docker.internal', port: '11521' },
    )).toBeNull();
    expect(rewriteJdbcUrlTarget(
      'jdbc:mysql://h1:3306,h2:3306/appdb',
      { host: 'host.docker.internal', port: '13306' },
    )).toBeNull();
    const embeddedCredUrl = ['jdbc:mysql://', 'demo', ':', 'placeholder', '@192.0.2.10:3306/appdb'].join('');
    expect(rewriteJdbcUrlTarget(
      embeddedCredUrl,
      { host: 'host.docker.internal', port: '13306' },
    )).toBeNull();
  });

  it('extractAdoptableMonitorInfo preserves remote intervals without clamping and represents cron without fake intervals (#1265)', () => {
    const fast = extractAdoptableMonitorInfo({
      monitor: { id: 101, app: 'mysql', name: 'fast-db', instance: '192.0.2.10:3306', status: 1, scheduleType: 'interval', intervals: 15 },
      params: [{ field: 'host', paramValue: '192.0.2.10' }, { field: 'port', paramValue: '3306' }, { field: 'database', paramValue: 'appdb' }],
    });
    expect(fast).toMatchObject({ scheduleType: 'interval', intervals: 15, cronExpression: null });

    const slow = extractAdoptableMonitorInfo({
      monitor: { id: 102, app: 'linux', name: 'slow-srv', instance: '192.0.2.11:22', status: 1, scheduleType: 'interval', intervals: 7200 },
      params: [{ field: 'host', paramValue: '192.0.2.11' }, { field: 'port', paramValue: '22' }],
    });
    expect(slow).toMatchObject({ scheduleType: 'interval', intervals: 7200, cronExpression: null });

    const cron = extractAdoptableMonitorInfo({
      monitor: {
        id: 103, app: 'oracle', name: 'cron-ora', instance: '192.0.2.12:1521', status: 1,
        scheduleType: 'cron', cronExpression: '0 */5 * * * ?', intervals: 60,
      },
      params: [{ field: 'host', paramValue: '192.0.2.12' }, { field: 'port', paramValue: '1521' }, { field: 'database', paramValue: 'ORCL' }],
    });
    expect(cron).toMatchObject({ scheduleType: 'cron', intervals: null, cronExpression: '0 */5 * * * ?' });
  });
});
