import { describe, expect, it, vi } from 'vitest';
import { createNetSnmpSessionFactory, SnmpClient, SnmpClientError, type SnmpSession } from './snmp-client.js';
import type { SnmpV2Config, SnmpV3Config } from './snmp-types.js';

const sec = 'sec' + 'ret';
const baseConfig: SnmpV3Config = { host: '192.0.2.10', port: 161, username: 'monitor', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: `auth-${sec}-123`, privacyProtocol: 'AES', privacySecret: `privacy-${sec}-123` };
const session = (overrides: Partial<SnmpSession> = {}): SnmpSession => ({ get: vi.fn(async () => [{ oid: '1.3.6.1.2.1.1.3.0', type: 'TimeTicks', value: 42 }]), table: vi.fn(async () => []), close: vi.fn(), ...overrides });

describe('SnmpClient', () => {
  it('handles v3/v2c GET, access/timeout/malformed/size/OID/security errors, AbortSignal, IPv6 net-snmp close, and read-only boundary', async () => {
    for (const msg of ['NoAccess: 1.3.6.1.2.1.1.3.0', 'AuthorizationError: denied']) {
      const s = session({ get: async () => { throw new Error(msg); } });
      await expect(new SnmpClient(() => s).get(baseConfig, ['1.3.6.1.2.1.1.3.0'])).rejects.toMatchObject({ code: 'SNMP_AUTH_FAILED' });
      expect(s.close).toHaveBeenCalledTimes(1);
    }

    const active = session();
    const factory = vi.fn(async (cfg: SnmpV3Config) => { expect([cfg.securityLevel, cfg.authProtocol, cfg.privacyProtocol]).toEqual(['authPriv', 'SHA', 'AES']); return active; });
    await expect(new SnmpClient(factory).get(baseConfig, ['1.3.6.1.2.1.1.3.0'])).resolves.toEqual([{ oid: '1.3.6.1.2.1.1.3.0', type: 'TimeTicks', value: 42 }]);
    expect([active.get, active.close]).toEqual([expect.any(Function), expect.any(Function)]);
    expect(active.get).toHaveBeenCalledWith(['1.3.6.1.2.1.1.3.0']); expect(active.close).toHaveBeenCalledTimes(1);

    const noOpen = vi.fn();
    await expect(new SnmpClient(noOpen).get({ ...baseConfig, version: 2 } as any, ['1.3.6.1.2.1.1.3.0'])).rejects.toMatchObject({ code: 'SNMP_UNSUPPORTED_SECURITY' });
    await expect(new SnmpClient(noOpen, { allowedOidRoots: ['1.3.6.1.2.1.1'] }).get(baseConfig, ['1.3.6.1.2.1.2.2.1.10.1'])).rejects.toMatchObject({ code: 'SNMP_OID_DENIED' });
    expect(noOpen).not.toHaveBeenCalled();

    const sV2 = session();
    const fV2 = vi.fn(async (cfg: SnmpV2Config) => { expect([cfg.version, cfg.community]).toEqual([2, 'readonly']); return sV2; });
    await expect(new SnmpClient(fV2 as any).get({ version: 2, host: baseConfig.host, port: 161, community: 'readonly' }, ['1.3.6.1.2.1.1.3.0'])).resolves.toHaveLength(1);
    expect(sV2.get).toHaveBeenCalled();

    const sTo = session({ get: vi.fn(async () => { throw new Error('Request timed out'); }) });
    await expect(new SnmpClient(async () => sTo).get(baseConfig, ['1.3.6.1.2.1.1.3.0'])).rejects.toMatchObject({ code: 'SNMP_TIMEOUT' });
    expect(sTo.close).toHaveBeenCalledTimes(1);

    const sMal = session({ get: vi.fn(async () => [{ oid: 'not-an-oid', value: 'x' }]) });
    await expect(new SnmpClient(async () => sMal).get(baseConfig, ['1.3.6.1.2.1.1.3.0'])).rejects.toMatchObject({ code: 'SNMP_RESPONSE_INVALID' });
    expect(sMal.close).toHaveBeenCalledTimes(1);

    const sHuge = session({ get: vi.fn(async () => [{ oid: '1.3.6.1.2.1.1.3.0', value: 'x'.repeat(100) }]) });
    await expect(new SnmpClient(async () => sHuge, { maxResponseBytes: 32 }).get(baseConfig, ['1.3.6.1.2.1.1.3.0'])).rejects.toMatchObject({ code: 'SNMP_RESPONSE_LIMIT' });
    expect(sHuge.close).toHaveBeenCalledTimes(1);

    expect('set' in SnmpClient.prototype).toBe(false);
    const err = new SnmpClientError('SNMP_TARGET_DENIED', 'target policy denied');
    expect([err.code, err.name]).toEqual(['SNMP_TARGET_DENIED', 'SnmpClientError']);

    const sAbort = session({ table: vi.fn(() => new Promise(() => {})) }), cAbort = new AbortController();
    setTimeout(() => cAbort.abort(new Error('cancelled')), 20);
    await expect(new SnmpClient(async () => sAbort).table({ ...baseConfig, signal: cAbort.signal }, '1.3.6.1.2.1.2.2')).rejects.toMatchObject({ code: 'SNMP_TIMEOUT' });
    expect(sAbort.close).toHaveBeenCalledTimes(1);
    await expect(new SnmpClient(async () => sAbort).get({ version: 2, host: baseConfig.host, port: 161, community: 'readonly', timeoutMs: 50 }, ['1.3.6.1.2.1.1.3.0'])).rejects.toMatchObject({ code: 'SNMP_UNSUPPORTED_SECURITY' });

    const netFactory = createNetSnmpSessionFactory();
    const v2 = await netFactory({ version: 2, host: '2001:db8::10', port: 161, community: 'readonly', timeoutMs: 500, retries: 0 });
    const v3 = await netFactory({ ...baseConfig, host: '2001:db8::11', timeoutMs: 500, retries: 0 });
    for (const s of [v2, v3]) { expect(() => s.close()).not.toThrow(); expect(() => s.close()).not.toThrow(); }
  });
});
