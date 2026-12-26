import { createHash, timingSafeEqual } from 'node:crypto';
import { Client, ClientChannel, ConnectConfig } from 'ssh2';
import { authorizeServerTarget } from './security/server-target-policy.js';
import { createCredentialSshHostVerifier, normalizeOptionalSshHostKeyFingerprint } from './security/ssh-host-key.js';

interface SshIdentity {
  sshTrustMode?: string | null; host: string; port: number; username: string;
  credentialType: string; hostKeyFingerprint?: string; credentialFingerprint: string;
}
interface SshSession { client: Client; lastUsed: number; inUse: boolean; identity: SshIdentity; ticket: number; }
interface InflightAcquisition extends SshIdentity {
  ticket: number; hostKeyComparable: boolean; cancelled: boolean; capacityReserved: boolean;
  client?: Client; fail?: (error: Error) => void;
}
interface RevocationScope {
  host: string; port: number; hasUsername: boolean; username?: string; hasType: boolean;
  credentialType?: string; hasHostKey: boolean; hostKeyFingerprint?: string; credentialFingerprint?: string;
}
interface SshSessionRevocation {
  host: string; port: number; username?: string; credentialType?: string;
  hostKeyFingerprint?: string | null; credentialValue?: string;
}
interface PoolStats { total: number; idle: number; active: number; }
interface SshPoolConfig {
  maxSessionsPerServer: number; readyTimeoutMs: number; keepaliveIntervalMs: number;
  keepaliveCountMax: number; commandTimeoutMs: number;
}
interface ExecCommandOptions { timeoutMs?: number; maxOutputBytes?: number; stdin?: string; }
interface ExecCommandResult { stdout: string; stderr: string; exitCode: number | null; signal: string | null; truncated: boolean; }

const DEFAULT_CONFIG: SshPoolConfig = {
  maxSessionsPerServer: 3, readyTimeoutMs: 10000, keepaliveIntervalMs: 60000, keepaliveCountMax: 3, commandTimeoutMs: 15000,
};

const fingerprintCredential = (credentialType: string, credentialValue: string): string =>
  createHash('sha256').update('slide-ssh-session-credential-v1').update('\0').update(credentialType).update('\0').update(credentialValue).digest('hex');

function sameFingerprint(left: string, right: string): boolean {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function matchesScope(target: SshIdentity, scope: RevocationScope, hostKeyComparable = true): boolean {
  if (target.host !== scope.host || target.port !== scope.port) return false;
  if (scope.hasUsername && target.username !== scope.username) return false;
  if (scope.hasType && target.credentialType !== scope.credentialType) return false;
  if (scope.hasHostKey && (!hostKeyComparable || target.hostKeyFingerprint !== scope.hostKeyFingerprint)) return false;
  if (scope.credentialFingerprint && !sameFingerprint(target.credentialFingerprint, scope.credentialFingerprint)) return false;
  return true;
}

class SshSessionPool {
  private sessions: SshSession[] = [];
  private inflight: InflightAcquisition[] = [];
  private nextTicket = 0;
  private config: SshPoolConfig;

  constructor(config?: Partial<SshPoolConfig>) { this.config = { ...DEFAULT_CONFIG, ...config }; }

  async getConnection(
    host: string, port: number, username: string, credentialType: string, credentialValue: string,
    hostKeyFingerprint?: string | null, sshTrustMode?: string | null,
  ): Promise<Client> {
    const verifier = createCredentialSshHostVerifier(credentialType, hostKeyFingerprint, sshTrustMode);
    const acq = this._trackInflight(host, port, username, credentialType, credentialValue, hostKeyFingerprint);
    try {
      const target = await authorizeServerTarget({ host, port });
      this._rejectIfRevoked(acq);
      const identity = this._identity(target.hostname, target.port, username, credentialType, credentialValue, hostKeyFingerprint);
      identity.sshTrustMode = credentialType === 'key' ? sshTrustMode : undefined;
      Object.assign(acq, identity, { hostKeyComparable: true });
      this._rejectIfRevoked(acq);

      const existing = this.sessions.find(s => this._sameIdentity(s, identity) && !s.inUse);
      if (existing) { existing.inUse = true; existing.lastUsed = Date.now(); return existing.client; }

      const serverSessions = this.sessions.filter(s => s.identity.host === target.hostname && s.identity.port === target.port);
      const pendingCount = this.inflight.filter(item => item.capacityReserved && item.host === target.hostname && item.port === target.port).length;
      if (serverSessions.length + pendingCount >= this.config.maxSessionsPerServer) {
        const oldestIdle = serverSessions.filter(s => !s.inUse).sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (oldestIdle) this._remove(oldestIdle);
        else throw new Error(`Max SSH sessions (${this.config.maxSessionsPerServer}) reached for ${host}:${port}`);
      }

      acq.capacityReserved = true;
      const client = await this._connect(target.address, target.port, username, credentialType, credentialValue, acq, verifier);
      this._rejectIfRevoked(acq, client);
      this._abandonIfSuperseded(acq.ticket, identity, client);
      this._evictSuperseded(identity);

      this.sessions.push({ client, lastUsed: Date.now(), inUse: true, identity, ticket: acq.ticket });
      acq.capacityReserved = false;
      return client;
    } finally {
      this.inflight = this.inflight.filter(item => item !== acq);
    }
  }

  releaseConnection(client: Client): void {
    const session = this.sessions.find(s => s.client === client);
    if (session) { session.inUse = false; session.lastUsed = Date.now(); }
  }

  closeConnection(client: Client): void {
    const session = this.sessions.find(s => s.client === client);
    if (session) this._remove(session);
  }

  closeAll(): void {
    for (const acq of this.inflight) { acq.cancelled = true; this._endClient(acq.client); this._failAcquisition(acq, new Error('SSH_SESSION_REVOKED')); }
    for (const session of this.sessions) this._endClient(session.client);
    this.sessions = [];
  }

  revokeSessions(criteria: SshSessionRevocation): number {
    const scope = this._revocationScope(criteria);
    let cancelled = 0;
    for (const acq of this.inflight) {
      if (acq.cancelled || !matchesScope(acq, scope, acq.hostKeyComparable)) continue;
      acq.cancelled = true;
      this._endClient(acq.client);
      this._failAcquisition(acq, new Error('SSH_SESSION_REVOKED'));
      cancelled += 1;
    }
    const matched = this.sessions.filter(s => matchesScope(s.identity, scope));
    for (const session of matched) this._remove(session);
    return cancelled + matched.length;
  }

  async execCommands(client: Client, commands: string[], options: ExecCommandOptions = {}): Promise<ExecCommandResult[]> {
    const results: ExecCommandResult[] = [];
    for (const cmd of commands) results.push(await this._execCommand(client, cmd, options));
    return results;
  }

  getPoolStats(): PoolStats {
    const total = this.sessions.length, active = this.sessions.filter(s => s.inUse).length;
    return { total, idle: total - active, active };
  }

  private _identity(host: string, port: number, username: string, credentialType: string, credentialValue: string, hostKeyFingerprint?: string | null): SshIdentity {
    if (typeof username !== 'string' || typeof credentialType !== 'string' || typeof credentialValue !== 'string') throw new Error('SSH_CREDENTIAL_IDENTITY_INVALID');
    return {
      host, port, username, credentialType,
      hostKeyFingerprint: normalizeOptionalSshHostKeyFingerprint(hostKeyFingerprint),
      credentialFingerprint: fingerprintCredential(credentialType, credentialValue),
    };
  }

  private _sameIdentity(session: SshSession, id: SshIdentity): boolean {
    const s = session.identity;
    return s.host === id.host && s.port === id.port && s.username === id.username && s.sshTrustMode === id.sshTrustMode
      && s.credentialType === id.credentialType && s.hostKeyFingerprint === id.hostKeyFingerprint
      && sameFingerprint(s.credentialFingerprint, id.credentialFingerprint);
  }

  private _evictSuperseded(id: SshIdentity): void {
    for (const s of this.sessions.filter(s => s.identity.host === id.host && s.identity.port === id.port && s.identity.username === id.username && !this._sameIdentity(s, id))) {
      this._remove(s);
    }
  }

  private _trackInflight(host: string, port: number, username: string, credentialType: string, credentialValue: string, hostKeyFingerprint?: string | null): InflightAcquisition {
    let normalizedHostKey: string | undefined, hostKeyComparable = false;
    try { normalizedHostKey = normalizeOptionalSshHostKeyFingerprint(hostKeyFingerprint); hostKeyComparable = true; } catch { hostKeyComparable = false; }
    const acq: InflightAcquisition = {
      ticket: ++this.nextTicket, host: typeof host === 'string' ? host.trim().toLowerCase() : '', port: Number(port),
      username, credentialType, hostKeyFingerprint: normalizedHostKey, hostKeyComparable,
      credentialFingerprint: typeof credentialType === 'string' && typeof credentialValue === 'string' ? fingerprintCredential(credentialType, credentialValue) : '',
      cancelled: false, capacityReserved: false,
    };
    this.inflight.push(acq);
    return acq;
  }

  private _revocationScope(c: SshSessionRevocation): RevocationScope {
    if (!c || typeof c.host !== 'string' || !c.host.trim()) throw new Error('SSH_REVOCATION_TARGET_INVALID');
    const port = Number(c.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('SSH_REVOCATION_TARGET_INVALID');
    const has = (k: string) => Object.prototype.hasOwnProperty.call(c, k);
    const hasUsername = has('username'), hasType = has('credentialType'), hasHostKey = has('hostKeyFingerprint'), hasSecret = has('credentialValue');
    if ((hasUsername && typeof c.username !== 'string') || (hasType && typeof c.credentialType !== 'string') || (hasSecret && typeof c.credentialValue !== 'string')) {
      throw new Error('SSH_REVOCATION_TARGET_INVALID');
    }
    if (hasSecret && !hasType) throw new Error('SSH_REVOCATION_CREDENTIAL_TYPE_REQUIRED');
    return {
      host: c.host.trim().toLowerCase(), port, hasUsername, username: c.username, hasType, credentialType: c.credentialType, hasHostKey,
      hostKeyFingerprint: hasHostKey ? normalizeOptionalSshHostKeyFingerprint(c.hostKeyFingerprint) : undefined,
      credentialFingerprint: hasSecret ? fingerprintCredential(c.credentialType!, c.credentialValue!) : undefined,
    };
  }

  private _rejectIfRevoked(acq: InflightAcquisition, client?: Client): void {
    if (!acq.cancelled) return;
    this._endClient(client ?? acq.client);
    throw new Error('SSH_SESSION_REVOKED');
  }

  private _failAcquisition(acq: InflightAcquisition, error: Error): void {
    const fail = acq.fail; acq.fail = undefined; fail?.(error);
  }

  private _abandonIfSuperseded(ticket: number, id: SshIdentity, client: Client): void {
    if (!this.sessions.some(s => s.ticket > ticket && s.identity.host === id.host && s.identity.port === id.port && s.identity.username === id.username && !this._sameIdentity(s, id))) return;
    this._endClient(client);
    throw new Error('SSH_SESSION_SUPERSEDED');
  }

  private _endClient(client: Client | undefined): void {
    if (!client) return;
    try { client.end(); } catch { /* ignore */ }
  }

  private _remove(session: SshSession): void {
    if (!this.sessions.includes(session)) return;
    this.sessions = this.sessions.filter(s => s !== session);
    this._endClient(session.client);
  }

  private _connect(
    address: string, port: number, username: string, credentialType: string, credentialValue: string,
    acq: InflightAcquisition, hostVerifier: ReturnType<typeof createCredentialSshHostVerifier>,
  ): Promise<Client> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      acq.client = client;
      let settled = false;
      const finish = (action: () => void) => { if (!settled) { settled = true; action(); } };
      const fail = (err: Error) => finish(() => reject(err));
      acq.fail = fail;

      const connectConfig: ConnectConfig = {
        host: address, port, username,
        readyTimeout: this.config.readyTimeoutMs, keepaliveInterval: this.config.keepaliveIntervalMs,
        keepaliveCountMax: this.config.keepaliveCountMax,
        ...(hostVerifier ? { hostVerifier } : {}),
        [credentialType === 'password' ? 'password' : 'privateKey']: credentialValue,
      };

      client.on('ready', () => {
        if (acq.cancelled) { this._endClient(client); fail(new Error('SSH_SESSION_REVOKED')); return; }
        finish(() => resolve(client));
      });
      client.on('error', (err: Error) => fail(acq.cancelled ? new Error('SSH_SESSION_REVOKED') : err));
      client.on('close', () => {
        fail(new Error(acq.cancelled ? 'SSH_SESSION_REVOKED' : 'SSH_CONNECTION_CLOSED'));
        const session = this.sessions.find(s => s.client === client);
        if (session) this._remove(session);
      });
      client.connect(connectConfig);
    });
  }

  private _execCommand(client: Client, command: string, options: ExecCommandOptions): Promise<ExecCommandResult> {
    return new Promise((resolve, reject) => {
      let commandChannel: ClientChannel | undefined, settled = false, outputBytes = 0;
      let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0);
      const maxOutputBytes = options.maxOutputBytes ?? 256 * 1024;

      const finishReject = (code: string, closeChannel = false) => {
        if (settled) return;
        settled = true; clearTimeout(timeout); reject(new Error(code));
        if (closeChannel && commandChannel) { try { commandChannel.close(); } catch { /* ignore */ } }
      };
      const append = (target: 'stdout' | 'stderr', data: Buffer | string) => {
        if (settled) return;
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (outputBytes + chunk.byteLength > maxOutputBytes) { finishReject('SSH_COMMAND_OUTPUT_LIMIT', true); return; }
        outputBytes += chunk.byteLength;
        if (target === 'stdout') stdout = Buffer.concat([stdout, chunk]); else stderr = Buffer.concat([stderr, chunk]);
      };
      const timeout = setTimeout(() => finishReject('SSH_COMMAND_TIMEOUT', true), options.timeoutMs ?? this.config.commandTimeoutMs);

      try {
        client.exec(command, (err: Error | undefined, channel?: ClientChannel) => {
          if (settled) { if (channel) { try { channel.close(); } catch { /* ignore */ } } return; }
          if (err) { finishReject('SSH_COMMAND_FAILED'); return; }
          if (!channel) { finishReject('SSH_COMMAND_PROTOCOL_ERROR'); return; }
          commandChannel = channel;
          channel.on('data', (d: Buffer | string) => append('stdout', d));
          channel.stderr.on('data', (d: Buffer | string) => append('stderr', d));
          channel.on('close', (exitCode?: number, signal?: string) => {
            if (settled) return;
            settled = true; clearTimeout(timeout);
            resolve({
              stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'),
              exitCode: typeof exitCode === 'number' ? exitCode : null,
              signal: typeof signal === 'string' ? signal : null, truncated: false,
            });
          });
          channel.on('error', () => finishReject('SSH_COMMAND_PROTOCOL_ERROR'));
          if (options.stdin !== undefined) {
            try { channel.end(options.stdin); } catch { finishReject('SSH_COMMAND_FAILED', true); }
          }
        });
      } catch { finishReject('SSH_COMMAND_FAILED'); }
    });
  }
}

const sshSessionPool = new SshSessionPool();
export default sshSessionPool;
export { SshSessionPool, SshPoolConfig, ExecCommandOptions, ExecCommandResult, SshSessionRevocation };
