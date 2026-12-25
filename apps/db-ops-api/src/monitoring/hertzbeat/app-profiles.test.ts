import { describe, expect, it } from 'vitest';
import {
  ALLOWED_HERTZBEAT_APPS,
  assertDatabasePasswordLength,
  buildDatabaseMonitorParams,
  buildNetworkMonitorParams,
  buildServerMonitorParams,
  catalogApp,
  DATABASE_PASSWORD_TOO_LONG,
  DEFAULT_ONLY_MONITOR_PARAM_FIELDS,
  extractAdoptableMonitorInfo,
  formatMonitorInstance,
  isDatabasePasswordWithinLimit,
  MAX_DB_PASSWORD_UTF8_BYTES,
  mergeMonitorParams,
  rewriteJdbcUrlTarget,
  SNMP_CREDENTIAL_PARAM_FIELDS,
} from './app-profiles.js';

const mkP = (id: number, monitorId: number, field: string, type: number, paramValue: string | null) => ({ id, monitorId, field, type, paramValue });
const byField = <T extends { field: string }>(params: readonly T[]) => new Map(params.map((p) => [p.field, p]));

describe('app-profiles', () => {
  it('exposes the 9 verified HertzBeat apps and maps ubuntu/centos to linux catalog', () => {
    expect(ALLOWED_HERTZBEAT_APPS).toEqual(['mysql', 'postgresql', 'oracle', 'dm', 'linux', 'ubuntu', 'centos', 'huawei_switch', 'snmp_if_mib']);
    expect(catalogApp('ubuntu')).toBe('linux');
    expect(catalogApp('centos')).toBe('linux');
    expect(catalogApp('dm')).toBe('dm');
  });

  it('enforces the 90 UTF-8 byte limit for database credentials', () => {
    expect(MAX_DB_PASSWORD_UTF8_BYTES).toBe(90);
    expect(isDatabasePasswordWithinLimit('a'.repeat(90))).toBe(true);
    expect(isDatabasePasswordWithinLimit('a'.repeat(91))).toBe(false);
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
    const dm = buildDatabaseMonitorParams({ dbType: 'dameng', host: '192.0.2.20', port: 5236, databaseName: 'IGNORED', username: 'SYSDBA', password: sampleVal });
    expect(dm.supported).toBe(true);
    expect(dm.value?.app).toBe('dm');
    expect(dm.value?.params.map((p) => p.field)).toEqual(['host', 'port', 'timeout', 'username', 'password']);
    expect(buildDatabaseMonitorParams({ dbType: 'oracle', host: '192.0.2.21', port: 1521, databaseName: '', username: 'mon', password: sampleVal }))
      .toEqual({ supported: false, reason: 'ORACLE_DATABASE_REQUIRED' });
  });

  it('maps huawei_switch SNMP enums and restricts snmp_if_mib to SNMPv3 authPriv SHA/AES', () => {
    const v2 = buildNetworkMonitorParams({ vendor: 'huawei', host: '192.0.2.30', snmpPort: 161, credentials: { protocol: 'snmpv2c', username: '', community: 'public-ro' } });
    expect(v2.supported).toBe(true);
    expect(v2.value?.app).toBe('huawei_switch');
    expect(byField(v2.value!.params).get('snmpVersion')?.paramValue).toBe('1');

    const v3 = buildNetworkMonitorParams({
      vendor: 'huawei', host: '192.0.2.31', snmpPort: 161,
      credentials: { protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'authPriv', authProtocol: 'MD5', authSecret: 'auth-val-1234', privacyProtocol: 'DES', privacySecret: 'priv-val-1234' },
    });
    expect(v3.supported).toBe(true);
    const v3Map = byField(v3.value!.params);
    expect(v3Map.get('snmpVersion')?.paramValue).toBe('3');
    expect(v3Map.get('contextName')).toEqual({ field: 'contextName', type: 1, paramValue: null });
    expect(v3Map.get('community')).toEqual({ field: 'community', type: 1, paramValue: null });
    expect(v3Map.get('authPasswordEncryption')?.paramValue).toBe('0');
    expect(v3Map.get('privPasswordEncryption')?.paramValue).toBe('0');

    expect(buildNetworkMonitorParams({ vendor: 'huawei', host: '192.0.2.31', snmpPort: 161, credentials: { protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'authNoPriv', authProtocol: 'SHA', authSecret: 'auth-val-1234' } }))
      .toEqual({ supported: false, reason: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV' });
    expect(buildNetworkMonitorParams({ vendor: 'huawei', host: '192.0.2.31', snmpPort: 161, credentials: { protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'noAuthNoPriv' } }))
      .toEqual({ supported: false, reason: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV' });
    expect(buildNetworkMonitorParams({ vendor: 'cisco', host: '192.0.2.32', snmpPort: 161, credentials: { protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'authPriv', authProtocol: 'MD5', authSecret: 'auth-val-1234', privacyProtocol: 'AES', privacySecret: 'priv-val-1234' } }))
      .toEqual({ supported: false, reason: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES' });

    const ciscoOk = buildNetworkMonitorParams({
      vendor: 'cisco', host: '192.0.2.33', snmpPort: 161,
      credentials: { protocol: 'snmpv3', username: 'snmpmon', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: 'auth-val-1234', privacyProtocol: 'AES', privacySecret: 'priv-val-1234' },
    });
    expect(ciscoOk.supported).toBe(true);
    expect(ciscoOk.value?.app).toBe('snmp_if_mib');
    expect(ciscoOk.value?.params.map((p) => p.field)).toEqual(['host', 'port', 'timeout', 'username', 'authPassphrase', 'privPassphrase']);
  });

  it('maps server ubuntu/centos and rejects SSH key auto-monitoring', () => {
    const ubuntu = buildServerMonitorParams({ osType: 'ubuntu', host: '192.0.2.40', port: 22, credentialType: 'password', username: 'ops', password: 'pw' });
    expect(ubuntu.supported).toBe(true);
    expect(ubuntu.value?.app).toBe('ubuntu');
    expect(buildServerMonitorParams({ osType: 'centos', host: '192.0.2.41', port: 22, credentialType: 'key', username: 'ops' }))
      .toEqual({ supported: false, reason: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' });
  });

  it('omits untouched type=2 secrets and preserves untouched type=1 plaintext passphrases verbatim', () => {
    const existing = [mkP(1, 10, 'host', 1, '192.0.2.50'), mkP(2, 10, 'password', 2, '******'), mkP(3, 10, 'authPassphrase', 1, 'existing-plain-auth'), mkP(4, 10, 'community', 1, 'existing-comm')];
    const noSecret = byField(mergeMonitorParams(existing, [{ field: 'host', type: 1, paramValue: '192.0.2.51' }, { field: 'password', type: 2, paramValue: '******' }, { field: 'authPassphrase', type: 1, paramValue: 'should-not-overwrite' }], { updateSecrets: false }));
    expect(noSecret.get('host')).toMatchObject({ id: 1, paramValue: '192.0.2.51' });
    expect(noSecret.get('password')).toBeUndefined();
    expect(noSecret.get('authPassphrase')).toMatchObject({ id: 3, paramValue: 'existing-plain-auth' });
    expect(noSecret.get('community')).toMatchObject({ id: 4, paramValue: 'existing-comm' });

    const withSecret = byField(mergeMonitorParams(existing, [{ field: 'host', type: 1, paramValue: '192.0.2.51' }, { field: 'password', type: 2, paramValue: 'rotated-val' }, { field: 'authPassphrase', type: 1, paramValue: 'rotated-auth' }], { updateSecrets: true }));
    expect(withSecret.get('password')).toMatchObject({ id: 2, paramValue: 'rotated-val' });
    expect(withSecret.get('authPassphrase')).toMatchObject({ id: 3, paramValue: 'rotated-auth' });
    expect(withSecret.get('community')).toMatchObject({ id: 4, paramValue: 'existing-comm' });

    const cleared = byField(mergeMonitorParams(
      [...existing, mkP(5, 10, 'username', 1, 'old-snmp-user')],
      [{ field: 'host', type: 1, paramValue: '192.0.2.51' }, { field: 'authPassphrase', type: 1, paramValue: 'rotated-auth' }],
      { updateSecrets: true, clearFields: SNMP_CREDENTIAL_PARAM_FIELDS },
    ));
    expect(cleared.get('community')).toMatchObject({ id: 4, monitorId: 10, type: 1, paramValue: null });
    expect(cleared.get('username')).toMatchObject({ id: 5, monitorId: 10, paramValue: null });
    expect(cleared.get('password')).toBeUndefined();
    expect(cleared.get('authPassphrase')).toMatchObject({ id: 3, paramValue: 'rotated-auth' });

    expect(mergeMonitorParams([mkP(6, 10, 'authPassphrase', 2, '******')], [], { updateSecrets: true, clearFields: SNMP_CREDENTIAL_PARAM_FIELDS }))
      .toEqual([mkP(6, 10, 'authPassphrase', 2, null)]);
  });

  it('clears all omitted huawei_switch type=1 SNMP fields to null and retains already-null rows across non-secret updates', () => {
    const existingV3 = [
      mkP(1, 77, 'host', 1, '192.0.2.1'), mkP(2, 77, 'port', 0, '161'), mkP(3, 77, 'timeout', 0, '6000'),
      mkP(4, 77, 'snmpVersion', 1, '3'), mkP(5, 77, 'username', 1, 'dummy-snmp-user'), mkP(6, 77, 'authPasswordEncryption', 1, '1'),
      mkP(7, 77, 'authPassphrase', 1, 'dummy-auth-val-1'), mkP(8, 77, 'privPasswordEncryption', 1, '1'),
      mkP(9, 77, 'privPassphrase', 1, 'dummy-priv-val-1'), mkP(10, 77, 'contextName', 1, 'dummy-ctx'), mkP(11, 77, 'community', 1, null),
    ];

    const v2Desired = buildNetworkMonitorParams({ vendor: 'huawei', host: '192.0.2.1', snmpPort: 161, credentials: { protocol: 'snmpv2c', username: '', community: 'dummy-comm-1' } });
    expect(v2Desired.supported).toBe(true);
    const switchedToV2 = mergeMonitorParams(existingV3, v2Desired.value!.params, { updateSecrets: true, clearFields: SNMP_CREDENTIAL_PARAM_FIELDS });
    const v2Map = byField(switchedToV2);
    for (const [field, id] of [['username', 5], ['authPasswordEncryption', 6], ['authPassphrase', 7], ['privPasswordEncryption', 8], ['privPassphrase', 9]] as const) {
      expect(v2Map.get(field)).toEqual(mkP(id, 77, field, 1, null));
    }
    expect(v2Map.get('community')).toEqual(mkP(11, 77, 'community', 1, 'dummy-comm-1'));
    expect(v2Map.get('port')).toEqual(mkP(2, 77, 'port', 0, '161'));
    expect(v2Map.get('timeout')).toEqual(mkP(3, 77, 'timeout', 0, '6000'));
    expect(v2Map.get('snmpVersion')).toEqual(mkP(4, 77, 'snmpVersion', 1, '1'));
    expect(v2Map.get('contextName')).toEqual(mkP(10, 77, 'contextName', 1, 'dummy-ctx'));

    const normalized = byField(mergeMonitorParams(existingV3, [{ field: 'authPassphrase', type: 1, paramValue: '' }, { field: 'privPassphrase', type: 1, paramValue: null }], { updateSecrets: true, clearFields: SNMP_CREDENTIAL_PARAM_FIELDS }));
    expect(normalized.get('authPassphrase')).toEqual(mkP(7, 77, 'authPassphrase', 1, null));
    expect(normalized.get('privPassphrase')).toEqual(mkP(9, 77, 'privPassphrase', 1, null));

    const nsMap = byField(mergeMonitorParams(switchedToV2, [{ field: 'host', type: 1, paramValue: '192.0.2.9' }, { field: 'timeout', type: 0, paramValue: '9000' }], { updateSecrets: false }));
    expect(nsMap.get('authPassphrase')).toEqual(mkP(7, 77, 'authPassphrase', 1, null));
    expect(nsMap.get('privPassphrase')).toEqual(mkP(9, 77, 'privPassphrase', 1, null));
    expect(nsMap.get('community')).toEqual(mkP(11, 77, 'community', 1, 'dummy-comm-1'));
    expect(nsMap.get('host')).toEqual(mkP(1, 77, 'host', 1, '192.0.2.9'));
    expect(nsMap.get('timeout')).toEqual(mkP(3, 77, 'timeout', 0, '6000'));

    const noClear = byField(mergeMonitorParams(switchedToV2, [{ field: 'host', type: 1, paramValue: '192.0.2.9' }], { updateSecrets: true }));
    expect(noClear.get('authPassphrase')).toEqual(mkP(7, 77, 'authPassphrase', 1, null));
    expect(noClear.get('privPassphrase')).toEqual(mkP(9, 77, 'privPassphrase', 1, null));

    const existingV2 = [mkP(1, 88, 'host', 1, '192.0.2.1'), mkP(2, 88, 'port', 0, '161'), mkP(3, 88, 'timeout', 0, '6000'), mkP(4, 88, 'snmpVersion', 1, '1'), mkP(5, 88, 'community', 1, 'dummy-comm-1')];
    const v3Desired = buildNetworkMonitorParams({ vendor: 'huawei', host: '192.0.2.1', snmpPort: 161, credentials: { protocol: 'snmpv3', username: 'dummy-v3-user', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: 'dummy-auth-val-2', privacyProtocol: 'AES', privacySecret: 'dummy-priv-val-2' } });
    expect(v3Desired.supported).toBe(true);
    const v3Map = byField(mergeMonitorParams(existingV2, v3Desired.value!.params, { updateSecrets: true, clearFields: SNMP_CREDENTIAL_PARAM_FIELDS }));
    expect(v3Map.get('community')).toEqual(mkP(5, 88, 'community', 1, null));
    expect(v3Map.get('contextName')).toEqual({ field: 'contextName', type: 1, paramValue: null });
    expect(v3Map.get('snmpVersion')).toEqual(mkP(4, 88, 'snmpVersion', 1, '3'));
  });

  it('preserves remote collector tuning params verbatim on update and only backfills missing defaults (#1265)', () => {
    const existing = [
      mkP(1, 50, 'host', 1, '192.0.2.10'), mkP(2, 50, 'port', 0, '3306'), mkP(3, 50, 'timeout', 0, '15000'),
      mkP(4, 50, 'enableSshTunnel', 1, 'true'), mkP(5, 50, 'reuseConnection', 1, 'false'), mkP(6, 50, 'useProxy', 1, 'true'),
      mkP(7, 50, 'sshTunnelHost', 1, '192.0.2.254'), mkP(8, 50, 'password', 2, '******'),
    ];
    const desired = [
      { field: 'host', type: 1, paramValue: '192.0.2.10' }, { field: 'port', type: 0, paramValue: '3306' }, { field: 'timeout', type: 0, paramValue: '6000' },
      { field: 'enableSshTunnel', type: 1, paramValue: 'false' }, { field: 'sshShareConnection', type: 1, paramValue: 'false' },
      { field: 'reuseConnection', type: 1, paramValue: 'true' }, { field: 'useProxy', type: 1, paramValue: 'false' }, { field: 'password', type: 2, paramValue: 'rotated-secret' },
    ];
    const m = byField(mergeMonitorParams(existing, desired, { updateSecrets: true }));
    expect(m.get('timeout')).toEqual(mkP(3, 50, 'timeout', 0, '15000'));
    expect(m.get('enableSshTunnel')).toEqual(mkP(4, 50, 'enableSshTunnel', 1, 'true'));
    expect(m.get('reuseConnection')).toEqual(mkP(5, 50, 'reuseConnection', 1, 'false'));
    expect(m.get('useProxy')).toEqual(mkP(6, 50, 'useProxy', 1, 'true'));
    expect(m.get('sshTunnelHost')).toEqual(mkP(7, 50, 'sshTunnelHost', 1, '192.0.2.254'));
    expect(m.get('password')).toEqual(mkP(8, 50, 'password', 2, 'rotated-secret'));
    expect(m.get('sshShareConnection')).toEqual({ field: 'sshShareConnection', type: 1, paramValue: 'false' });

    const pgExisting = [mkP(1, 51, 'host', 1, '192.0.2.15'), mkP(2, 51, 'port', 0, '5432'), mkP(3, 51, 'database', 1, 'orders_prod'), mkP(4, 51, 'url', 1, 'jdbc:postgresql://192.0.2.15:5432/orders_prod?sslmode=require')];
    const pgDesired = buildDatabaseMonitorParams({ dbType: 'postgresql', host: '192.0.2.15', port: 5432, databaseName: '', username: 'mon', password: 'new-val' });
    expect(pgDesired.supported).toBe(true);
    const pgMap = byField(mergeMonitorParams(pgExisting, pgDesired.value!.params, { updateSecrets: true, preserveExistingFields: new Set([...DEFAULT_ONLY_MONITOR_PARAM_FIELDS, 'database']) }));
    expect(pgMap.get('database')).toEqual(mkP(3, 51, 'database', 1, 'orders_prod'));
    expect(pgMap.get('url')).toEqual(mkP(4, 51, 'url', 1, 'jdbc:postgresql://192.0.2.15:5432/orders_prod?sslmode=require'));
  });

  it('preserves custom MySQL/Oracle/PG/DM JDBC URLs on unchanged target and rewrites only host/port on override change (#1265)', () => {
    const customMysqlUrl = 'jdbc:mysql://192.0.2.10:3306/appdb?useSSL=true&requireSSL=true&serverTimezone=UTC';
    const mysqlExisting = [mkP(1, 60, 'host', 1, '192.0.2.10'), mkP(2, 60, 'port', 0, '3306'), mkP(3, 60, 'database', 1, 'appdb'), mkP(4, 60, 'url', 1, customMysqlUrl), mkP(5, 60, 'password', 2, '******')];
    const mysqlPwOnly = buildDatabaseMonitorParams({ dbType: 'mysql', host: '192.0.2.10', port: 3306, databaseName: 'appdb', username: 'mon', password: 'new-pw' });
    expect(mysqlPwOnly.supported).toBe(true);
    expect(byField(mergeMonitorParams(mysqlExisting, mysqlPwOnly.value!.params, { updateSecrets: true })).get('url')).toEqual(mkP(4, 60, 'url', 1, customMysqlUrl));

    const mysqlMoved = buildDatabaseMonitorParams({ dbType: 'mysql', host: 'host.docker.internal', port: 13306, databaseName: 'appdb', username: 'mon' });
    expect(byField(mergeMonitorParams(mysqlExisting, mysqlMoved.value!.params, { updateSecrets: false })).get('url'))
      .toEqual(mkP(4, 60, 'url', 1, 'jdbc:mysql://host.docker.internal:13306/appdb?useSSL=true&requireSSL=true&serverTimezone=UTC'));

    const oracleSidUrl = 'jdbc:oracle:thin:@192.0.2.20:1521:ORCL';
    const oracleExisting = [mkP(1, 61, 'host', 1, '192.0.2.20'), mkP(2, 61, 'port', 0, '1521'), mkP(3, 61, 'database', 1, 'ORCL'), mkP(4, 61, 'url', 1, oracleSidUrl), mkP(5, 61, 'password', 2, '******')];
    const oraclePwOnly = buildDatabaseMonitorParams({ dbType: 'oracle', host: '192.0.2.20', port: 1521, databaseName: 'ORCL', username: 'mon', password: 'new-pw' });
    expect(byField(mergeMonitorParams(oracleExisting, oraclePwOnly.value!.params, { updateSecrets: true })).get('url')?.paramValue).toBe(oracleSidUrl);

    const oracleMoved = buildDatabaseMonitorParams({ dbType: 'oracle', host: 'host.docker.internal', port: 11521, databaseName: 'ORCL', username: 'mon' });
    expect(byField(mergeMonitorParams(oracleExisting, oracleMoved.value!.params, { updateSecrets: false })).get('url')?.paramValue).toBe('jdbc:oracle:thin:@host.docker.internal:11521:ORCL');

    expect(rewriteJdbcUrlTarget('jdbc:oracle:thin:@//192.0.2.20:1521/orclpdb1?oracle.net.CONNECT_TIMEOUT=10000', { host: 'host.docker.internal', port: '11521' }))
      .toBe('jdbc:oracle:thin:@//host.docker.internal:11521/orclpdb1?oracle.net.CONNECT_TIMEOUT=10000');
    expect(rewriteJdbcUrlTarget('jdbc:postgresql://192.0.2.30:5432/appdb?sslmode=verify-full', { host: '2001:db8::2', port: '15432' }))
      .toBe('jdbc:postgresql://[2001:db8::2]:15432/appdb?sslmode=verify-full');
    expect(rewriteJdbcUrlTarget('jdbc:dm://192.0.2.40:5236?loginEncrypt=true', { host: 'host.docker.internal', port: '15236' }))
      .toBe('jdbc:dm://host.docker.internal:15236?loginEncrypt=true');
    expect(rewriteJdbcUrlTarget('jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=192.0.2.20)(PORT=1521))(CONNECT_DATA=(SID=ORCL)))', { host: 'host.docker.internal', port: '11521' })).toBeNull();
    expect(rewriteJdbcUrlTarget('jdbc:mysql://h1:3306,h2:3306/appdb', { host: 'host.docker.internal', port: '13306' })).toBeNull();
    expect(rewriteJdbcUrlTarget(['jdbc:mysql://', 'demo', ':', 'placeholder', '@192.0.2.10:3306/appdb'].join(''), { host: 'host.docker.internal', port: '13306' })).toBeNull();
  });

  it('extractAdoptableMonitorInfo preserves remote intervals without clamping and represents cron without fake intervals (#1265)', () => {
    expect(extractAdoptableMonitorInfo({
      monitor: { id: 101, app: 'mysql', name: 'fast-db', instance: '192.0.2.10:3306', status: 1, scheduleType: 'interval', intervals: 15 },
      params: [{ field: 'host', paramValue: '192.0.2.10' }, { field: 'port', paramValue: '3306' }, { field: 'database', paramValue: 'appdb' }],
    })).toMatchObject({ scheduleType: 'interval', intervals: 15, cronExpression: null });

    expect(extractAdoptableMonitorInfo({
      monitor: { id: 102, app: 'linux', name: 'slow-srv', instance: '192.0.2.11:22', status: 1, scheduleType: 'interval', intervals: 7200 },
      params: [{ field: 'host', paramValue: '192.0.2.11' }, { field: 'port', paramValue: '22' }],
    })).toMatchObject({ scheduleType: 'interval', intervals: 7200, cronExpression: null });

    expect(extractAdoptableMonitorInfo({
      monitor: { id: 103, app: 'oracle', name: 'cron-ora', instance: '192.0.2.12:1521', status: 1, scheduleType: 'cron', cronExpression: '0 */5 * * * ?', intervals: 60 },
      params: [{ field: 'host', paramValue: '192.0.2.12' }, { field: 'port', paramValue: '1521' }, { field: 'database', paramValue: 'ORCL' }],
    })).toMatchObject({ scheduleType: 'cron', intervals: null, cronExpression: '0 */5 * * * ?' });
  });
});
