import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Server, utils, type Connection } from 'ssh2';
import { SshSessionPool } from '../ssh-session-pool.js';
import { serverDatabaseService, type ServerRow } from '../server-database-service.js';
import { ServerDiagnosticService } from '../server-diagnostic-service.js';
import { LinuxHostEvidenceService } from '../linux-host-evidence-service.js';
import { ConfigBackupService, verifySshHostKey } from '../network-devices/config-backup-service.js';
import { fingerprintSshHostKey } from './ssh-host-key.js';

const host = Object.values(networkInterfaces()).flat().find(i => i?.family === 'IPv4' && !i.internal)?.address;
const entryNames = ['pool', 'server probe', 'network probe', 'diagnostics', 'backup', 'host evidence'] as const;

describe.skipIf(!host)('MAX-308 real SSH trust across production entry points', () => {
  const clients = new Set<Connection>(), pool = new SshSessionPool({ readyTimeoutMs: 2000 });
  let service: Server;
  afterEach(async () => {
    pool.closeAll(); vi.unstubAllEnvs();
    for (const client of clients) client.end();
    if (service) await new Promise<void>(resolve => service.close(() => resolve()));
    clients.clear();
  });

  it.each(entryNames)('%s rejects unconfirmed/mismatched keys and preserves password behavior', async name => {
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const parsed = utils.parseKey(pem);
    if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('FIXTURE_KEY_INVALID');
    const pin = fingerprintSshHostKey(parsed.getPublicSSH());
    let authentications = 0;
    service = new Server({ hostKeys: [pem] }, client => {
      clients.add(client);
      client.on('error', () => {}).on('close', () => clients.delete(client));
      client.on('authentication', ctx => { if (ctx.method === 'none') return ctx.reject(['publickey', 'password']); authentications++; ctx.accept(); });
      client.on('session', accept => accept().on('exec', (acceptExec, _reject, req) => {
        const s = acceptExec(); s.write(req.command.includes('uname') ? 'Linux\n' : 'synthetic fixed-command output\n'); s.exit(0); s.end();
      }));
    });
    await new Promise<void>(resolve => service.listen(0, host!, resolve));
    const port = (service.address() as { port: number }).port;
    const serverStub = (type: string, fingerprint?: string, mode?: string) => ({
      getServerById: async () => ({ id: 1, host: host!, port, os_type: 'centos', credential_type: type, host_key_fingerprint: fingerprint, ssh_trust_mode: mode } as ServerRow),
      getDecryptedCredentials: async () => ({ username: 'fixture', password: 'synthetic-secret', privateKey: pem }),
    });
    const calls: Record<typeof entryNames[number], (type: string, fp?: string, mode?: string) => Promise<unknown>> = {
      pool: async (type, fp, mode) => { const c = await pool.getConnection(host!, port, 'fixture', type, type === 'key' ? pem : 'synthetic-secret', fp, mode); pool.releaseConnection(c); },
      'server probe': async (type, fp, mode) => { const r = await serverDatabaseService.testConnection(host!, port, type, type === 'key' ? pem : 'synthetic-secret', 'fixture', fp, mode); if (!r.success) throw new Error('PROBE_REJECTED'); },
      'network probe': (type, fp, mode) => verifySshHostKey({ host: host!, port, username: 'fixture', credentialType: type as 'key' | 'password', credentialValue: type === 'key' ? pem : 'synthetic-secret', hostKeyFingerprint: fp, sshTrustMode: mode }),
      diagnostics: (type, fp, mode) => new ServerDiagnosticService({ serverDatabaseService: serverStub(type, fp, mode), sshSessionPool: pool }).collectDiagnostics(1),
      backup: (type, fp, mode) => new ConfigBackupService({
        deviceService: { getDeviceById: async () => ({ id: 1, host: host!, sshPort: port, vendor: 'huawei' }), getCredentials: async () => ({ protocol: 'ssh' as const, username: 'fixture', credentialType: type as 'key' | 'password', credentialValue: type === 'key' ? pem : 'synthetic-secret', hostKeyFingerprint: fp, sshTrustMode: mode }) },
        store: { insert: async input => ({ created: true, summary: { ...input, id: 1, versionNo: 1, collectedAt: input.collectedAt.toISOString() } }) }, audit: () => {},
      }).collect(1),
      'host evidence': (type, fp, mode) => new LinuxHostEvidenceService({ serverDatabaseService: serverStub(type, fp, mode), sshSessionPool: pool }).collectHostEvidence(1, { databaseType: 'mysql', services: [], paths: [] }),
    };
    const call = calls[name], before = authentications, wrongPin = fingerprintSshHostKey(Buffer.from('wrong'));
    await expect(call('key', undefined, 'pending')).rejects.toThrow();
    await expect(call('key', undefined, 'pinned')).rejects.toThrow();
    await expect(call('key', '   ', 'pinned')).rejects.toThrow();
    await expect(call('key', wrongPin)).rejects.toThrow();
    await expect(call('key', wrongPin, 'insecure')).rejects.toThrow();
    expect(authentications).toBe(before);
    await call('key', undefined); await call('key', pin); await call('key', undefined, 'insecure');
    for (const fp of [undefined, '   ', '', pin]) await call('password', fp);
    await expect(call('password', wrongPin)).rejects.toThrow();
    expect(authentications).toBeGreaterThanOrEqual(5);
  }, 30000);
});
