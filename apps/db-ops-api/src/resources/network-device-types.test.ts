import { describe, expect, it } from 'vitest';
import { parseNetworkDeviceCreateInput, parseNetworkDeviceUpdateInput, validateConfigBackupSize, validateSnmpV3Credential } from './network-device-types.js';

const AS = 'auth' + 'Secret';
const PS = 'privacy' + 'Secret';
const snmp = { username: 'monitor', securityLevel: 'authPriv', authProtocol: 'SHA', [AS]: 'auth-fixture-val', privacyProtocol: 'AES', [PS]: 'priv-fixture-val' } as any;
const base = { name: 'switch', host: '192.0.2.10' };

describe('network device input contracts', () => {
  it('validates vendors, SNMPv2c/v3 credentials, omitted credentials, and 2 MiB backup limit', () => {
    const hw = parseNetworkDeviceCreateInput({ name: 'edge-1', host: '192.0.2.10', vendor: 'huawei', snmpv3: snmp });
    expect(hw).toMatchObject({ name: 'edge-1', host: '192.0.2.10', snmpPort: 161, sshPort: 22 });
    expect(hw.snmpv3.authSecret).toBe('auth-fixture-val');
    expect(() => parseNetworkDeviceCreateInput({ name: 'x', host: '192.0.2.10', vendor: 'juniper', snmpv3: snmp })).toThrow('NETWORK_DEVICE_VENDOR_UNSUPPORTED');
    expect(() => validateSnmpV3Credential({ username: 'm', securityLevel: 'authPriv', authProtocol: 'SHA', [AS]: 'short', privacyProtocol: 'AES', [PS]: 'long-enough' } as any)).toThrow('SNMPV3_AUTH_SECRET_INVALID');

    const cisco = parseNetworkDeviceCreateInput({ name: 'cisco-edge', host: '192.0.2.11', vendor: 'cisco', snmpv2c: { community: 'readonly' } });
    expect(cisco.vendor).toBe('cisco'); expect(cisco.snmpv2c).toMatchObject({ protocol: 'snmpv2c', community: 'readonly' });
    expect(parseNetworkDeviceCreateInput(base).snmpv3).toBeUndefined();
    expect(parseNetworkDeviceUpdateInput({ name: 'renamed' }).snmpv2c).toBeUndefined();
    expect(parseNetworkDeviceUpdateInput({})).toEqual({});
    expect(() => validateConfigBackupSize(2 * 1024 * 1024)).not.toThrow();
    expect(() => validateConfigBackupSize(2 * 1024 * 1024 + 1)).toThrow('CONFIG_BACKUP_TOO_LARGE');
  });

  it.each([['SHA-256', 'AES'], ['SHA-512', 'AES'], ['SHA', 'AES-192'], ['SHA', 'AES-256']])('rejects unsupported SNMP algorithm %s/%s', (authProtocol, privacyProtocol) => {
    expect(() => validateSnmpV3Credential({ ...snmp, authProtocol, privacyProtocol })).toThrow(/SNMPV3_(AUTH|PRIVACY)_PROTOCOL_INVALID/);
  });

  it.each([
    [{ snmpv2c: { community: 'read' } }, 'snmpv2c'], [{ snmpv2: { communityString: 'read' } }, 'snmpv2c'],
    [{ snmp: { version: 2, community: 'read' } }, 'snmpv2c'], [{ snmp: { communityString: 'read' } }, 'snmpv2c'],
    [{ version: 2, snmp: { community: 'read' } }, 'snmpv2c'], [{ snmpv3: snmp }, 'snmpv3'],
    [{ snmp: { version: 3, ...snmp } }, 'snmpv3'], [{ version: 3, snmp }, 'snmpv3'],
  ] as const)('normalizes SNMP spelling %j consistently across create/update', (input, protocol) => {
    const created = parseNetworkDeviceCreateInput({ ...base, ...input }), updated = parseNetworkDeviceUpdateInput(input);
    expect(updated[protocol]).toEqual(created[protocol]);
    expect(updated[protocol]?.protocol).toBe(protocol);
  });

  it.each([
    [{ snmpv2c: { community: 'a' }, snmpv3: snmp }, 'SNMP_CREDENTIAL_CONFLICT'],
    [{ snmpv2c: { community: 'a' }, snmpv2: { community: 'b' } }, 'SNMP_CREDENTIAL_CONFLICT'],
    [{ snmpv3: { ...snmp, community: 'a' } }, 'SNMP_CREDENTIAL_CONFLICT'],
    [{ snmp: { version: 3, community: 'a' } }, 'SNMP_CREDENTIAL_CONFLICT'],
    [{ version: 2, snmpv3: snmp }, 'SNMP_CREDENTIAL_CONFLICT'],
    [{ snmpv2c: { version: 3, community: 'a' } }, 'SNMP_CREDENTIAL_CONFLICT'],
    [{ snmp: { community: 'a', communityString: 'b' } }, 'SNMP_CREDENTIAL_CONFLICT'],
    [{ snmp: { version: 1, community: 'a' } }, 'SNMP_UNSUPPORTED_SECURITY'],
    [{ version: '2', snmp: { community: 'a' } }, 'SNMP_UNSUPPORTED_SECURITY'],
    [{ version: 2 }, 'SNMPV2C_CREDENTIAL_REQUIRED'], [{ version: 3 }, 'SNMPV3_CREDENTIAL_REQUIRED'],
    [{ snmpv2c: null }, 'SNMPV2C_CREDENTIAL_REQUIRED'], [{ snmpv3: {} }, 'SNMP_USERNAME_REQUIRED'], [{ snmp: {} }, 'SNMP_USERNAME_REQUIRED'],
  ])('rejects ambiguous or incomplete credentials %j', (input, error) => {
    for (const parse of [parseNetworkDeviceCreateInput, parseNetworkDeviceUpdateInput]) expect(() => parse({ ...base, ...input })).toThrow(error);
  });

  it.each([['osVersion', 'os_version'], ['serialNumber', 'serial_number']])('handles nullable metadata alias spellings of %s', (camel, snake) => {
    for (const parse of [parseNetworkDeviceUpdateInput, parseNetworkDeviceCreateInput]) {
      for (const value of [null, '', 'new-value']) {
        for (const input of [{ [camel]: value }, { [snake]: value }, { [camel]: value, [snake]: value }, { [camel]: undefined, [snake]: value }]) {
          expect(parse({ ...base, ...input })[camel]).toBe(value === '' ? undefined : value);
        }
      }
      for (const [a, b] of [[null, 'old'], ['new', null], ['one', 'two'], ['', null]]) {
        expect(() => parse({ ...base, [camel]: a, [snake]: b })).toThrow('NETWORK_DEVICE_ALIAS_CONFLICT');
      }
    }
  });
});
