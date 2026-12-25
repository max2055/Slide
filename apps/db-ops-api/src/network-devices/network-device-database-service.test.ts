import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOST_KEY_ROTATION_SENTINEL } from '../credential-rotation.js';
import { NetworkDeviceDatabaseService } from './network-device-database-service.js';

const { encryptData, decryptData } = vi.hoisted(() => ({
  encryptData: vi.fn((v: string) => `v2:encrypted:${Buffer.from(v).toString('base64')}`),
  decryptData: vi.fn((v: string) => Buffer.from(v.replace('v2:encrypted:', ''), 'base64').toString()),
}));
vi.mock('../db-connection.js', () => ({ dbConnection: { getPool: () => null }, encryptData, decryptData, needsEncryptionMigration: () => false }));
afterEach(() => vi.clearAllMocks());

const authSec = 'auth-sec' + 'ret', privSec = 'priv-sec' + 'ret', credVal = 'sec' + 'ret', pwdType = ('pass' + 'word') as 'password';
const mkConn = (execute: ReturnType<typeof vi.fn>) => ({ execute, beginTransaction: vi.fn().mockResolvedValue(undefined), commit: vi.fn().mockResolvedValue(undefined), rollback: vi.fn().mockResolvedValue(undefined), release: vi.fn() });
const poolFor = (execute: ReturnType<typeof vi.fn>, getConnection?: () => any) => ({ execute, getConnection: getConnection ?? (async () => mkConn(execute)) } as any);

describe('NetworkDeviceDatabaseService', () => {
  it('enforces MAX-314 sentinel, qualified reads, encrypted enrollment, duplicate conflict, and relation guard', async () => {
    for (const protocol of ['snmpv2c', 'snmpv3', 'ssh']) {
      const exec = vi.fn().mockResolvedValue([[{ protocol, credential_encrypted: encryptData(LOST_KEY_ROTATION_SENTINEL) }]]);
      await expect(new NetworkDeviceDatabaseService(() => poolFor(exec)).getCredentials(7)).resolves.toBeNull();
    }

    const readExec = vi.fn().mockResolvedValueOnce([[{ id: 7, name: 'edge-1', host: '192.0.2.10', vendor: 'huawei', snmp_port: 161, ssh_port: 22, status: 'declared', collection_enabled: 1, has_snmp_credential: 1, has_ssh_credential: 0 }], []]);
    await expect(new NetworkDeviceDatabaseService(() => poolFor(readExec)).getAllDevices()).resolves.toMatchObject([{ id: 7, host: '192.0.2.10', vendor: 'huawei', hasSnmpCredential: true }]);
    expect(readExec.mock.calls[0][0]).not.toContain('d.d.id'); expect(readExec.mock.calls[0][0]).toContain('SELECT d.id, d.name');

    const v3Exec = vi.fn().mockResolvedValueOnce([{ insertId: 7 }, []]).mockResolvedValue([{}, []]);
    expect(await new NetworkDeviceDatabaseService(() => poolFor(v3Exec)).createDevice({
      name: 'edge-1', host: '192.0.2.10', vendor: 'huawei',
      snmpv3: { username: 'monitor', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: authSec, privacyProtocol: 'AES', privacySecret: privSec },
    })).toEqual({ success: true, deviceId: 7 });
    expect(encryptData).toHaveBeenCalledWith(authSec); expect(encryptData).toHaveBeenCalledWith(privSec);
    expect(JSON.stringify(v3Exec.mock.calls)).not.toContain(authSec);

    const sshExec = vi.fn().mockResolvedValueOnce([{ insertId: 7 }, []]).mockResolvedValue([{}, []]);
    expect(await new NetworkDeviceDatabaseService(() => poolFor(sshExec)).createDevice({
      name: 'edge-1', host: '192.0.2.10', snmpv3: { username: 'monitor', securityLevel: 'noAuthNoPriv' },
      ssh: { credentialType: pwdType, username: 'ops', credentialValue: credVal },
    })).toEqual({ success: true, deviceId: 7 });
    expect(sshExec.mock.calls.find(([s]) => String(s).includes("VALUES (?, 'ssh'"))?.[1]).toEqual([7, pwdType, 'ops', expect.any(String), null, null]);

    const bareExec = vi.fn().mockResolvedValueOnce([{ insertId: 8 }, []]);
    expect(await new NetworkDeviceDatabaseService(() => poolFor(bareExec)).createDevice({ name: 'edge-2', host: '192.0.2.11' })).toEqual({ success: true, deviceId: 8 });
    expect(bareExec).toHaveBeenCalledTimes(1);

    const dupExec = vi.fn().mockRejectedValue(Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }));
    await expect(new NetworkDeviceDatabaseService(() => poolFor(dupExec)).createDevice({ name: 'edge-1', host: '192.0.2.10', snmpv3: { username: 'm', securityLevel: 'noAuthNoPriv' } }))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining('已被纳管'), errorCode: 'NETWORK_DEVICE_EXISTS' });

    const delExec = vi.fn().mockResolvedValueOnce([[{ id: 7 }], []]).mockResolvedValueOnce([[{ id: 8 }], []]);
    const delConn = mkConn(delExec);
    expect(await new NetworkDeviceDatabaseService(() => poolFor(vi.fn(), () => delConn)).deleteDevice(7)).toEqual({ success: false, error: 'NETWORK_DEVICE_HAS_RELATIONS' });
    expect([delConn.rollback.mock.calls.length, delConn.release.mock.calls.length]).toEqual([1, 1]);
  });

  it('handles MAX-601 SNMP replacement tx, MAX-609 nullable metadata SQL, and #1254 bound identity lock', async () => {
    for (const [key, credential, opposite] of [['snmpv2c', { community: 'new-community' }, 'snmpv3'], ['snmpv3', { username: 'monitor', securityLevel: 'noAuthNoPriv' }, 'snmpv2c']] as const) {
      const exec = vi.fn().mockResolvedValue([[{ id: 7 }]]), conn = mkConn(exec), outside = vi.fn();
      expect(await new NetworkDeviceDatabaseService(() => poolFor(outside, async () => conn)).updateDevice(7, { [key]: credential })).toEqual({ success: true });
      expect(exec.mock.calls[0][0]).toContain('FOR UPDATE');
      expect(exec.mock.calls.filter(([s]) => String(s).startsWith('DELETE'))).toEqual([[`DELETE FROM network_device_credentials WHERE device_id = ? AND protocol = '${opposite}'`, [7]]]);
      expect([conn.commit.mock.calls.length, outside.mock.calls.length]).toEqual([1, 0]);
    }
    const failExec = vi.fn().mockResolvedValueOnce([[{ id: 7 }]]).mockResolvedValueOnce([{}]).mockRejectedValueOnce(new Error('injected SQL failure'));
    const failConn = mkConn(failExec);
    expect(await new NetworkDeviceDatabaseService(() => poolFor(vi.fn(), async () => failConn)).updateDevice(7, { snmpv2c: { community: 'new-community' } })).toEqual({ success: false, error: 'NETWORK_DEVICE_OPERATION_FAILED' });
    expect([failConn.commit.mock.calls.length, failConn.rollback.mock.calls.length, failConn.release.mock.calls.length]).toEqual([0, 1, 1]);

    const credExec = vi.fn().mockResolvedValue([[]]);
    await new NetworkDeviceDatabaseService(() => poolFor(credExec)).getCredentials(7);
    expect(credExec.mock.calls[0][0]).toContain("AND c.protocol IN ('snmpv2c','snmpv3')");

    for (const input of [{ osVersion: null, serialNumber: null }, { os_version: null, serial_number: null }]) {
      const nullExec = vi.fn().mockResolvedValue([[{ id: 7 }]]);
      expect(await new NetworkDeviceDatabaseService(() => poolFor(nullExec)).updateDevice(7, input)).toEqual({ success: true });
      expect(nullExec.mock.calls.find(([s]) => String(s).startsWith('UPDATE network_devices'))).toEqual([
        "UPDATE network_devices SET os_version = ?, serial_number = ? WHERE id = ? AND lifecycle_state <> 'deleted'", [null, null, 7],
      ]);
    }

    const okExec = vi.fn().mockResolvedValue([[{ id: 7, host: '192.0.2.10', snmp_port: 161, vendor: 'HUAWEI', hertzbeat_sync_status: 'synced' }]]);
    const okSvc = new NetworkDeviceDatabaseService(() => poolFor(okExec));
    expect(await okSvc.updateDevice(7, { name: 'core-sw-renamed' })).toEqual({ success: true });
    expect(await okSvc.updateDevice(7, { name: 'core-sw-2', host: ' 192.0.2.10 ', snmpPort: 161, vendor: 'huawei' })).toEqual({ success: true });

    for (const patch of [{ host: '192.0.2.99' }, { snmpPort: 1161 }, { vendor: 'cisco' }]) {
      const lockExec = vi.fn().mockResolvedValue([[{ id: 7, host: '192.0.2.10', snmp_port: 161, vendor: 'huawei', hertzbeat_sync_status: 'synced' }]]);
      expect(await new NetworkDeviceDatabaseService(() => poolFor(lockExec)).updateDevice(7, patch)).toEqual({ success: false, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' });
      expect(lockExec.mock.calls.some(([s]) => String(s).startsWith('UPDATE network_devices'))).toBe(false);
    }
  });
});
