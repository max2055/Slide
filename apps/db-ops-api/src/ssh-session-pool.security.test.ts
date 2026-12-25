import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fingerprintSshHostKey } from './security/ssh-host-key.js';

const mocks = vi.hoisted(() => ({
  authorizeTarget: vi.fn(), connectConfigs: [] as any[], clients: [] as any[],
  holdReady: false, held: [] as Array<{ fire: () => void }>, endMode: 'silent' as 'silent' | 'close' | 'close-and-error',
}));

vi.mock('./security/server-target-policy', () => ({ authorizeServerTarget: mocks.authorizeTarget }));
vi.mock('ssh2', () => ({
  Client: class {
    private handlers: Record<string, (...args: any[]) => void> = {};
    end = vi.fn(() => {
      if (mocks.endMode === 'silent') return;
      this.handlers.close?.();
      if (mocks.endMode === 'close-and-error') this.handlers.error?.(new Error('SSH_SOCKET_CLOSED'));
    });
    on(event: string, handler: (...args: any[]) => void) { this.handlers[event] = handler; return this; }
    emit(event: string, ...args: any[]) { this.handlers[event]?.(...args); }
    connect(config: any) {
      mocks.connectConfigs.push(config); mocks.clients.push(this);
      if (config.password === 'throw-connect') throw new Error('SSH_CONNECT_THROW');
      const fire = () => { if (config.password === 'reject-auth' || config.privateKey === 'reject-auth') this.handlers.error?.(new Error('SSH_AUTH_FAILED')); else this.handlers.ready?.(); };
      if (mocks.holdReady) { mocks.held.push({ fire }); return; }
      queueMicrotask(fire);
    }
    exec() {}
  },
}));

import sshSessionPool, { SshSessionPool } from './ssh-session-pool.js';

const HOST = 'ssh.internal.example', fp = (s: string) => fingerprintSshHostKey(Buffer.from(s));
const conn = (pool: SshSessionPool, user = 'root', type: 'password' | 'key' = 'password', cred = 'test-cred', hostFp?: string | null, host = HOST, port = 22) =>
  pool.getConnection(host, port, user, type, cred, hostFp);
const catchMsg = (p: Promise<unknown>) => p.then(() => 'unexpected success', (e: Error) => e.message);
const endOf = (c: unknown) => (c as any).end;

describe('SSH session pool target and identity controls', () => {
  const pools: SshSessionPool[] = [];
  const limitedPool = (limit = 1) => { const p = new SshSessionPool({ maxSessionsPerServer: limit }); pools.push(p); return p; };

  beforeEach(() => {
    mocks.connectConfigs.length = 0; mocks.clients.length = 0; mocks.held.length = 0; mocks.holdReady = false; mocks.endMode = 'silent';
    mocks.authorizeTarget.mockReset().mockResolvedValue({ hostname: HOST, address: '10.20.30.40', port: 22 });
  });
  afterEach(() => { sshSessionPool.closeAll(); for (const p of pools.splice(0)) p.closeAll(); });

  it('MAX-310 reserves pending capacity and transfers it to a reusable session', async () => {
    const pool = limitedPool(); mocks.holdReady = true;
    const pending = conn(pool), competing = catchMsg(conn(pool, 'other', 'key', 'other-key', fp('capacity'), ` ${HOST.toUpperCase().replace('INTERNAL.EXAMPLE', 'internal.example')} `));
    await Promise.resolve(); const started = mocks.held.length; mocks.held.forEach(({ fire }) => fire());
    const client = await pending;
    expect(await competing).toContain('Max SSH sessions (1) reached'); expect(started).toBe(1);
    expect(pool.getPoolStats()).toEqual({ total: 1, idle: 0, active: 1 });
    await expect(conn(pool)).rejects.toThrow('Max SSH sessions (1) reached');
    pool.releaseConnection(client); expect(await conn(pool)).toBe(client); expect(mocks.connectConfigs).toHaveLength(1);
  });

  it('MAX-310 bounds 100 simultaneous handshakes and keeps another host and port independent', async () => {
    const pool = limitedPool(3);
    mocks.authorizeTarget.mockImplementation(async ({ host, port }) => ({ hostname: host.trim().toLowerCase(), address: '10.20.30.40', port }));
    mocks.holdReady = true;
    const requests = Array.from({ length: 100 }, () => conn(pool).then(client => ({ client }), (e: Error) => ({ error: e.message })));
    const otherHost = conn(pool, 'root', 'password', 'test-cred', undefined, 'other.internal.example');
    const otherPort = conn(pool, 'root', 'password', 'test-cred', undefined, HOST, 2222);
    await Promise.resolve(); const started = mocks.held.length; mocks.held.forEach(({ fire }) => fire());
    const results = await Promise.all(requests); await Promise.all([otherHost, otherPort]);
    expect(started).toBe(5); expect(results.filter(r => 'client' in r)).toHaveLength(3);
    expect(results.filter(r => 'error' in r && r.error.includes('Max SSH sessions (3) reached'))).toHaveLength(97);
    expect(pool.getPoolStats()).toEqual({ total: 5, idle: 0, active: 5 });
  });

  it.each(['reject-auth', 'throw-connect'])('MAX-310 releases capacity after %s', async (cred) => {
    const pool = limitedPool();
    await expect(conn(pool, 'root', 'password', cred)).rejects.toThrow();
    expect(await conn(pool, 'root', 'password', 'valid')).toBe(mocks.clients[1]);
    expect(pool.getPoolStats()).toEqual({ total: 1, idle: 0, active: 1 });
  });

  it.each(['revoke', 'closeAll'])('MAX-310 releases a silent pending socket on %s and ignores late ready', async (action) => {
    const pool = limitedPool(); mocks.holdReady = true;
    const pending = catchMsg(conn(pool)); await Promise.resolve();
    if (action === 'revoke') pool.revokeSessions({ host: HOST, port: 22 }); else pool.closeAll();
    mocks.holdReady = false; const replacement = await conn(pool);
    expect(await pending).toBe('SSH_SESSION_REVOKED'); mocks.held[0].fire();
    expect(replacement).toBe(mocks.clients[1]); expect(pool.getPoolStats()).toEqual({ total: 1, idle: 0, active: 1 });
  });

  it('MAX-310 releases a handshake that closes without error or ready', async () => {
    const pool = limitedPool(); mocks.holdReady = true;
    const pending = catchMsg(conn(pool)); await Promise.resolve(); mocks.clients[0].emit('close');
    expect(await pending).toBe('SSH_CONNECTION_CLOSED'); mocks.holdReady = false; await conn(pool);
    expect(pool.getPoolStats()).toEqual({ total: 1, idle: 0, active: 1 });
  });

  it('MAX-310 replaces the oldest idle different identity while pending capacity is occupied', async () => {
    const pool = limitedPool(2), old = await conn(pool, 'old-user', 'password', 'old');
    pool.releaseConnection(old); mocks.holdReady = true;
    const first = conn(pool, 'user-1'), second = conn(pool, 'user-2'), third = catchMsg(conn(pool, 'user-3'));
    await Promise.resolve(); mocks.held.forEach(({ fire }) => fire()); await Promise.all([first, second]);
    expect(await third).toContain('Max SSH sessions (2) reached'); expect(endOf(old)).toHaveBeenCalledOnce();
    expect(pool.getPoolStats()).toEqual({ total: 2, idle: 0, active: 2 });
  });

  it('authorizes every acquisition, pins the socket address, and verifies a stored host key', async () => {
    const key = Buffer.from('known-host-key');
    await conn(sshSessionPool, 'operator', 'password', 'test-cred', fingerprintSshHostKey(key));
    expect(mocks.authorizeTarget).toHaveBeenCalledWith({ host: HOST, port: 22 }); expect(mocks.connectConfigs[0].host).toBe('10.20.30.40');
    expect(mocks.connectConfigs[0].hostVerifier(key)).toBe(true); expect(mocks.connectConfigs[0].hostVerifier(Buffer.from('wrong-key'))).toBe(false);
  });

  it('connects without installing a host verifier when the stored fingerprint is absent', async () => {
    await conn(sshSessionPool, 'operator', 'password', 'test-cred', null);
    expect(mocks.connectConfigs).toHaveLength(1); expect(mocks.connectConfigs[0]).not.toHaveProperty('hostVerifier');
  });

  it('reuses one idle session only for the same account, credential, and host key', async () => {
    const fingerprint = fp('known-host-key'), cred = 'root-secret-not-for-logs';
    const first = await conn(sshSessionPool, 'root', 'password', cred, fingerprint, 'SSH.internal.example');
    sshSessionPool.releaseConnection(first);
    const reused = await conn(sshSessionPool, 'root', 'password', cred, `${fingerprint}=`);
    expect(reused).toBe(first); expect(mocks.connectConfigs).toHaveLength(1); sshSessionPool.releaseConnection(reused);

    const otherAccount = await conn(sshSessionPool, 'operator', 'password', cred, fingerprint);
    expect(otherAccount).not.toBe(first); expect(endOf(first)).not.toHaveBeenCalled();
    expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 2, idle: 1, active: 1 }); sshSessionPool.releaseConnection(otherAccount);

    await expect(conn(sshSessionPool, 'root', 'password', 'reject-auth', fingerprint)).rejects.toThrow('SSH_AUTH_FAILED');
    expect(endOf(first)).not.toHaveBeenCalled(); expect(await conn(sshSessionPool, 'root', 'password', cred, fingerprint)).toBe(first);
  });

  it('ends the old session when the password, key, or host fingerprint changes', async () => {
    const fingerprint = fp('known-host-key'), rotatedFingerprint = fp('rotated-host-key');
    const root = await conn(sshSessionPool, 'root', 'password', 'old-password', fingerprint);
    const changedPassword = await conn(sshSessionPool, 'root', 'password', 'new-password', fingerprint);
    expect(changedPassword).not.toBe(root); expect(endOf(root)).toHaveBeenCalledOnce(); sshSessionPool.releaseConnection(changedPassword);

    const changedType = await conn(sshSessionPool, 'root', 'key', 'new-password', fingerprint);
    expect(changedType).not.toBe(changedPassword); expect(endOf(changedPassword)).toHaveBeenCalledOnce(); sshSessionPool.releaseConnection(changedType);

    const changedHostKey = await conn(sshSessionPool, 'root', 'key', 'new-password', rotatedFingerprint);
    expect(changedHostKey).not.toBe(changedType); expect(endOf(changedType)).toHaveBeenCalledOnce(); expect(mocks.connectConfigs).toHaveLength(4);
    expect(JSON.stringify(sshSessionPool.getPoolStats())).not.toContain('old-password'); expect(JSON.stringify(sshSessionPool.getPoolStats())).not.toContain('new-password');
  });

  it('revokes one account on the shared pool without closing another account or logging the secret', async () => {
    const cred = 'revoked-private-key-material', lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
    try {
      const root = await conn(sshSessionPool, 'root', 'key', cred, fp('identity')), operator = await conn(sshSessionPool, 'operator', 'key', 'operator-key', fp('identity'));
      sshSessionPool.releaseConnection(root); sshSessionPool.releaseConnection(operator);
      expect(sshSessionPool.revokeSessions({ host: ' SSH.internal.example ', port: 22, username: 'root', credentialType: 'key', credentialValue: cred })).toBe(1);
      expect(endOf(root)).toHaveBeenCalledOnce(); expect(endOf(operator)).not.toHaveBeenCalled();
      expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 1, idle: 1, active: 0 });
      expect(await conn(sshSessionPool, 'root', 'key', cred, fp('identity'))).not.toBe(root);
      expect(sshSessionPool.revokeSessions({ host: HOST, port: 22 })).toBe(2);
      expect(() => sshSessionPool.revokeSessions({ host: HOST, port: 22, credentialValue: cred })).toThrow('SSH_REVOCATION_CREDENTIAL_TYPE_REQUIRED');
      await expect(conn(sshSessionPool, 'root', 'password', cred, 'not-a-fingerprint')).rejects.toThrow('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
      await expect(conn(sshSessionPool, 'root', 'password', cred, 'not-a-fingerprint')).rejects.not.toThrow(cred);
    } finally { spies.forEach(s => s.mockRestore()); }
    expect(`${lines.join('\n')}\n${JSON.stringify(mocks.connectConfigs.map(c => Object.keys(c)))}`).not.toContain(cred);
    expect(mocks.connectConfigs.some(c => c.privateKey === cred)).toBe(true);
  });

  it('cancels an acquisition revoked during authorization before it connects', async () => {
    const cred = 'authorize-window-secret', pooled = await conn(sshSessionPool, 'operator', 'password', cred, null);
    sshSessionPool.releaseConnection(pooled);
    const pending = conn(sshSessionPool, 'operator', 'password', cred, null, ' SSH.internal.example '), otherAccount = conn(sshSessionPool, 'root', 'password', 'other-account-secret', null);
    expect(sshSessionPool.revokeSessions({ host: HOST, port: 22, username: 'operator', credentialType: 'password', credentialValue: cred })).toBe(2);
    await expect(pending).rejects.toThrow('SSH_SESSION_REVOKED'); await expect(pending).rejects.not.toThrow(cred);
    const kept = await otherAccount;
    expect(endOf(kept)).not.toHaveBeenCalled(); expect(mocks.connectConfigs).toHaveLength(2); expect(endOf(pooled)).toHaveBeenCalledOnce();
    expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 1, idle: 0, active: 1 });
    expect(await conn(sshSessionPool, 'operator', 'password', cred, null)).not.toBe(pooled); expect(endOf(kept)).not.toHaveBeenCalled();
    expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 2, active: 2 });
  });

  it('drops a ready login that was already connecting when its identity was revoked', async () => {
    const fingerprint = fp('known-host-key'), otherFingerprint = fp('other-host-key'), oldCred = 'connecting-old-secret', otherCred = 'connecting-other-secret';
    const revoked = conn(sshSessionPool, 'operator', 'password', oldCred, fingerprint);
    const otherAccount = conn(sshSessionPool, 'root', 'password', otherCred, fingerprint);
    const otherKey = conn(sshSessionPool, 'operator', 'key', oldCred, otherFingerprint);
    await Promise.resolve(); expect(mocks.connectConfigs).toHaveLength(3);
    expect(sshSessionPool.revokeSessions({ host: HOST, port: 22, username: 'operator', credentialType: 'password', credentialValue: oldCred, hostKeyFingerprint: fingerprint })).toBe(1);
    await expect(revoked).rejects.toThrow('SSH_SESSION_REVOKED'); await expect(revoked).rejects.not.toThrow(oldCred); expect(endOf(mocks.clients[0])).toHaveBeenCalled();
    const [keptAccount, keptKey] = await Promise.all([otherAccount, otherKey]);
    expect(endOf(keptAccount)).not.toHaveBeenCalled(); expect(endOf(keptKey)).not.toHaveBeenCalled();
    expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 2, active: 2 });
    sshSessionPool.releaseConnection(keptAccount); expect(await conn(sshSessionPool, 'root', 'password', otherCred, fingerprint)).toBe(keptAccount);
    expect(mocks.connectConfigs).toHaveLength(3);
  });

  it('discards an older login that finishes after a newer identity is pooled', async () => {
    const fingerprint = fp('known-host-key'); mocks.holdReady = true;
    const oldPending = conn(sshSessionPool, 'root', 'password', 'old-password', fingerprint), newPending = conn(sshSessionPool, 'root', 'password', 'new-password', fingerprint);
    await Promise.resolve(); expect(mocks.held).toHaveLength(2);
    mocks.held[1].fire(); const newer = await newPending; mocks.held[0].fire();
    await expect(oldPending).rejects.toThrow('SSH_SESSION_SUPERSEDED'); await expect(oldPending).rejects.not.toThrow('old-password');
    expect(endOf(mocks.clients[0])).toHaveBeenCalled(); expect(endOf(newer)).not.toHaveBeenCalled();
    expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 1, active: 1 });
    sshSessionPool.releaseConnection(newer); mocks.holdReady = false;
    expect(await conn(sshSessionPool, 'root', 'password', 'new-password', fingerprint)).toBe(newer);
    expect(await conn(sshSessionPool, 'root', 'password', 'old-password', fingerprint)).not.toBe(newer);
    expect(endOf(newer)).toHaveBeenCalledOnce(); expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 1, active: 1 });
  });

  it('settles a revoked handshake when the socket closes without ready or error', async () => {
    const cred = 'close-only-secret'; mocks.holdReady = true; mocks.endMode = 'close';
    const revoked = conn(sshSessionPool, 'operator', 'password', cred, null), otherAccount = conn(sshSessionPool, 'root', 'password', 'kept-secret', null);
    await Promise.resolve(); expect(mocks.connectConfigs).toHaveLength(2);
    expect(sshSessionPool.revokeSessions({ host: HOST, port: 22, username: 'operator', credentialType: 'password', credentialValue: cred })).toBe(1);
    await expect(revoked).rejects.toThrow('SSH_SESSION_REVOKED'); await expect(revoked).rejects.not.toThrow(cred);
    expect((sshSessionPool as any).inflight).toHaveLength(1); expect(endOf(mocks.clients[0])).toHaveBeenCalledOnce();
    expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 0 });
    mocks.held[1].fire(); expect(endOf(await otherAccount)).not.toHaveBeenCalled();
    expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 1, active: 1 }); expect((sshSessionPool as any).inflight).toHaveLength(0);
  });

  it('settles a revoked handshake when the transport emits no further event', async () => {
    mocks.holdReady = true; mocks.endMode = 'silent';
    const revoked = conn(sshSessionPool, 'operator', 'password', 'silent-secret', null);
    await Promise.resolve(); expect(mocks.held).toHaveLength(1);
    expect(sshSessionPool.revokeSessions({ host: HOST, port: 22, username: 'operator' })).toBe(1);
    await expect(revoked).rejects.toThrow('SSH_SESSION_REVOKED');
    expect((sshSessionPool as any).inflight).toHaveLength(0); expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 0 });
    mocks.held[0].fire(); expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 0 }); expect((sshSessionPool as any).inflight).toHaveLength(0);
  });

  it('settles a revoked handshake once when close, error, and ready all arrive', async () => {
    mocks.holdReady = true; mocks.endMode = 'close-and-error';
    const cred = 'duplicate-event-secret'; let settlements = 0;
    const revoked = conn(sshSessionPool, 'operator', 'password', cred, null).then(() => { settlements++; return 'resolved'; }, (e: Error) => { settlements++; return e.message; });
    await Promise.resolve();
    expect(sshSessionPool.revokeSessions({ host: HOST, port: 22, username: 'operator', credentialType: 'password', credentialValue: cred })).toBe(1);
    mocks.held[0].fire(); endOf(mocks.clients[0])();
    await expect(revoked).resolves.toBe('SSH_SESSION_REVOKED'); expect(settlements).toBe(1);
    expect(sshSessionPool.getPoolStats()).toMatchObject({ total: 0 }); expect((sshSessionPool as any).inflight).toHaveLength(0);
  });
});
