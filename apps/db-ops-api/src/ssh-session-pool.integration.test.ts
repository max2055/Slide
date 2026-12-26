import { generateKeyPairSync } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { Server, utils, type Connection, type PasswordAuthContext } from 'ssh2';
import { SshSessionPool } from './ssh-session-pool.js';
import { fingerprintSshHostKey } from './security/ssh-host-key.js';

const address = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal)?.address;

describe.skipIf(!address)('MAX-310 real SSH handshake capacity', () => {
  const pools: SshSessionPool[] = [], services: Array<{ server: Server; clients: Set<Connection> }> = [];

  afterEach(async () => {
    for (const p of pools.splice(0)) p.closeAll();
    await Promise.all(services.splice(0).map(async ({ server, clients }) => {
      for (const client of clients) client.end();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }));
  });

  async function service() {
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' });
    const key = utils.parseKey(privateKey);
    if (key instanceof Error || Array.isArray(key)) throw new Error('TEST_HOST_KEY_INVALID');
    const fingerprint = fingerprintSshHostKey(key.getPublicSSH()), clients = new Set<Connection>(), held: PasswordAuthContext[] = [];
    let connections = 0;
    const server = new Server({ hostKeys: [privateKey] }, client => {
      connections++; clients.add(client);
      client.on('error', () => undefined).on('close', () => clients.delete(client));
      client.on('authentication', ctx => {
        if (ctx.method !== 'password') return ctx.reject(['password']);
        if (ctx.password === 'hold') held.push(ctx); else if (ctx.password === 'valid') ctx.accept(); else ctx.reject(['password']);
      });
      client.on('ready', () => client.on('session', accept => accept().on('exec', acceptExec => { const s = acceptExec(); s.exit(0); s.end('max310-controlled-command\n'); })));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, address!, resolve); });
    services.push({ server, clients });
    const addr = server.address();
    if (typeof addr === 'string') throw new Error('TEST_PORT_INVALID');
    return { port: addr.port, fingerprint, held, connections: () => connections };
  }

  const pool = (limit = 1) => { const p = new SshSessionPool({ maxSessionsPerServer: limit, readyTimeoutMs: 2000 }); pools.push(p); return p; };

  it('bounds 40 simultaneous real handshakes, transfers reservations, reuses and executes', async () => {
    const target = await service(), instance = pool(2);
    const calls = Array.from({ length: 40 }, () => instance.getConnection(address!, target.port, 'max310', 'password', 'hold', target.fingerprint)
      .then(client => ({ client }), (err: Error) => ({ error: err.message })));
    await expect.poll(() => target.held.length).toBe(2); expect(target.connections()).toBe(2);
    target.held.forEach(ctx => ctx.accept());
    const results = await Promise.all(calls), accepted = results.flatMap(r => 'client' in r ? [r.client] : []);
    expect(accepted).toHaveLength(2);
    expect(results.filter(r => 'error' in r && r.error.includes('Max SSH sessions (2) reached'))).toHaveLength(38);
    expect(instance.getPoolStats()).toEqual({ total: 2, active: 2, idle: 0 });
    instance.releaseConnection(accepted[0]);
    const reused = await instance.getConnection(address!, target.port, 'max310', 'password', 'hold', target.fingerprint);
    expect(reused).toBe(accepted[0]);
    expect((await instance.execCommands(reused, ['max310-test']))[0]).toMatchObject({ stdout: 'max310-controlled-command\n', exitCode: 0 });
    expect(target.connections()).toBe(2);
  });

  it('releases a real failed login and revoked pending handshake without blocking another port', async () => {
    const target = await service(), other = await service(), instance = pool();
    await expect(instance.getConnection(address!, target.port, 'max310', 'password', 'invalid', target.fingerprint)).rejects.toThrow();
    const pending = instance.getConnection(address!, target.port, 'max310', 'password', 'hold', target.fingerprint).then(() => 'unexpected success', (err: Error) => err.message);
    await expect.poll(() => target.held.length).toBe(1);
    await instance.getConnection(address!, other.port, 'max310', 'password', 'valid', other.fingerprint);
    expect(instance.revokeSessions({ host: address!, port: target.port })).toBe(1);
    expect(await pending).toBe('SSH_SESSION_REVOKED');
    await instance.getConnection(address!, target.port, 'max310', 'password', 'valid', target.fingerprint);
    expect(instance.getPoolStats()).toEqual({ total: 2, active: 2, idle: 0 });
  });
});
