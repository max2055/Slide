import { createHash, randomUUID } from 'node:crypto';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import { decryptData, dbConnection, encryptData } from '../db-connection.js';
import { auditLogManager } from '../audit/audit-log.js';
import { authorizeNetworkDeviceTarget, type AuthorizedNetworkDeviceTarget } from '../security/network-device-target-policy.js';
import { createCredentialSshHostVerifier, normalizeOptionalSshHostKeyFingerprint } from '../security/ssh-host-key.js';
import type { ConfigBackupSummary } from '../resources/network-device-types.js';
import { networkDeviceDatabaseService, type NetworkDeviceCredentials, type NetworkDeviceDatabaseService } from './network-device-database-service.js';

export const CONFIG_BACKUP_MAX_BYTES = 2 * 1024 * 1024;
export const CONFIG_BACKUP_DIFF_MAX_BYTES = 512 * 1024;
export const CONFIG_BACKUP_RESULT_UNCONFIRMED = 'CONFIG_BACKUP_RESULT_UNCONFIRMED';
export const CONFIG_BACKUP_COMMANDS = Object.freeze(['screen-length 0 temporary', 'display current-configuration'] as const);
const CISCO_CONFIG_BACKUP_COMMANDS = Object.freeze(['terminal length 0', 'show running-config'] as const);

function backupCommands(vendor?: string): readonly string[] {
  if (vendor === 'cisco') return CISCO_CONFIG_BACKUP_COMMANDS;
  if (!vendor || vendor === 'huawei') return CONFIG_BACKUP_COMMANDS;
  throw new ConfigBackupError('CONFIG_BACKUP_VENDOR_UNSUPPORTED');
}

export type ConfigBackupErrorCode =
  | 'NETWORK_DEVICE_NOT_FOUND' | 'SSH_CREDENTIAL_READ_FAILED' | 'CONFIG_BACKUP_VENDOR_UNSUPPORTED'
  | 'SSH_CREDENTIAL_REQUIRED' | 'SSH_HOST_KEY_FINGERPRINT_REQUIRED' | 'SSH_HOST_KEY_MISMATCH'
  | 'SSH_TARGET_DENIED' | 'SSH_CONNECT_FAILED' | 'SSH_COMMAND_FAILED' | 'SSH_COMMAND_TIMEOUT'
  | 'CONFIG_OUTPUT_LIMIT' | 'CONFIG_EMPTY' | 'CONFIG_BACKUP_NOT_FOUND' | 'CONFIG_BACKUP_DIFF_LIMIT'
  | 'CONFIG_BACKUP_STORE_UNAVAILABLE' | 'CONFIG_BACKUP_SAVED_AUDIT_FAILED';

export class ConfigBackupError extends Error {
  readonly code: ConfigBackupErrorCode;
  constructor(code: ConfigBackupErrorCode, options?: { cause?: unknown }) {
    super(code, options);
    this.name = 'ConfigBackupError';
    this.code = code;
  }
}

export interface ConfigBackupTarget { id: number; host: string; sshPort: number; vendor?: string; name?: string; }
export interface ConfigBackupConnection {
  exec(command: string): Promise<{ stdout: string; stderr?: string; exitCode?: number | null }>;
  end(): void | Promise<void>;
}
export interface ConfigBackupSshTransport {
  connect(input: {
    target: AuthorizedNetworkDeviceTarget; username: string; credentialType: 'password' | 'key';
    credentialValue: string; sshTrustMode?: string | null; hostKeyFingerprint?: string;
    onHostKeyCheck?: (verified: boolean) => void; readyTimeoutMs: number;
  }): Promise<ConfigBackupConnection>;
}
export interface SshHostKeyProbeInput {
  host: string; port: number; username: string; credentialType: 'password' | 'key';
  credentialValue: string; sshTrustMode?: string | null; hostKeyFingerprint?: string;
}
export interface SshHostKeyProbeOptions {
  authorizeTarget?: typeof authorizeNetworkDeviceTarget; transport?: ConfigBackupSshTransport;
  targetPolicy?: { allowedCidrs?: string; allowedPorts?: readonly number[]; production?: boolean }; readyTimeoutMs?: number;
}
export interface ConfigBackupStore {
  list?(deviceId: number, limit: number): Promise<ConfigBackupSummary[]>;
  find?(deviceId: number, backupId: number): Promise<StoredConfigBackup | null>;
  insert?(input: {
    deviceId: number; contentEncrypted: string; contentSha256: string; sourceProtocol: 'ssh';
    collectedAt: Date; sizeBytes: number; redactionStatus: ConfigBackupSummary['redactionStatus'];
    createdBy: number | null; scheduledRun?: { date: string; auditId: string };
  }): Promise<ConfigBackupInsertResult>;
  getTarget?(deviceId: number): Promise<ConfigBackupTarget | null>;
  getCredentials?(deviceId: number): Promise<NetworkDeviceCredentials | null>;
  findByHash?(deviceId: number, contentSha256: string): Promise<ConfigBackupSummary | null>;
  nextVersion?(deviceId: number): Promise<number>;
  save?(record: Record<string, unknown>): Promise<Record<string, unknown>>;
  getById?(deviceId: number, backupId: number): Promise<Record<string, unknown> | null>;
}
export interface ConfigBackupTransport {
  collect(input: {
    host: string; port: number; username: string; credentialType: 'password' | 'key'; credentialValue: string;
    sshTrustMode?: string | null; hostKeyFingerprint?: string; commands: readonly string[]; timeoutMs: number; maxOutputBytes: number;
  }): Promise<{ stdout: string; truncated?: boolean }>;
}
export interface ConfigBackupCrypto { encrypt(value: string): string; decrypt(value: string): string; }
export interface StoredConfigBackup extends ConfigBackupSummary { contentEncrypted: string; }
export interface ConfigBackupInsertResult { summary: ConfigBackupSummary; created: boolean; }
export class ConfigBackupSavedAuditError extends ConfigBackupError {
  constructor(readonly result: ConfigBackupResult, cause: unknown) { super('CONFIG_BACKUP_SAVED_AUDIT_FAILED', { cause }); }
}
export interface ConfigBackupResult { summary: ConfigBackupSummary; preview: string; deduplicated: boolean; }
export interface ConfigBackupAuditEvent {
  auditId?: string; action: 'collect' | 'read_raw' | 'read_denied' | 'failed'; deviceId: number;
  backupId?: number; reason?: string; contentSha256?: string; sizeBytes?: number; actorId?: number | null;
}
export interface ConfigBackupServiceOptions {
  deviceService: Pick<NetworkDeviceDatabaseService, 'getDeviceById' | 'getCredentials'> | {
    getDeviceById(id: number): Promise<ConfigBackupTarget | null>;
    getCredentials(id: number, protocol?: 'ssh'): Promise<NetworkDeviceCredentials | null>;
  };
  store?: ConfigBackupStore; transport?: ConfigBackupSshTransport; authorizeTarget?: typeof authorizeNetworkDeviceTarget;
  clock?: () => Date; commandTimeoutMs?: number; maxOutputBytes?: number;
  audit?: (event: ConfigBackupAuditEvent) => Promise<void> | void;
  targetPolicy?: { allowedCidrs?: string; allowedPorts?: readonly number[]; production?: boolean };
}

export async function defaultConfigBackupAudit(event: ConfigBackupAuditEvent): Promise<void> {
  await auditLogManager.logConfigBackupAccess({
    auditId: event.auditId, userId: event.actorId == null ? undefined : String(event.actorId),
    action: event.action, deviceId: event.deviceId, backupId: event.backupId,
    reason: event.reason, contentSha256: event.contentSha256, sizeBytes: event.sizeBytes,
  });
}

function pool(): Pool {
  const value = dbConnection.getPool();
  if (!value) throw new ConfigBackupError('CONFIG_BACKUP_STORE_UNAVAILABLE');
  return value;
}

const SUMMARY_COLS = 'id, device_id AS deviceId, version_no AS versionNo, content_sha256 AS contentSha256, source_protocol AS sourceProtocol, collected_at AS collectedAt, size_bytes AS sizeBytes, redaction_status AS redactionStatus';
function asSummary(row: any): ConfigBackupSummary {
  return {
    id: Number(row.id), deviceId: Number(row.deviceId ?? row.device_id), versionNo: Number(row.versionNo ?? row.version_no),
    contentSha256: String(row.contentSha256 ?? row.content_sha256), sourceProtocol: row.sourceProtocol ?? row.source_protocol,
    collectedAt: new Date(row.collectedAt ?? row.collected_at).toISOString(), sizeBytes: Number(row.sizeBytes ?? row.size_bytes),
    redactionStatus: row.redactionStatus ?? row.redaction_status,
  };
}

export function createSqlStore(poolProvider: () => Pick<Pool, 'execute' | 'getConnection'> = pool): ConfigBackupStore {
  return {
    async list(deviceId, limit) {
      const [rows] = await poolProvider().execute(`SELECT ${SUMMARY_COLS} FROM network_device_config_backups WHERE device_id = ? ORDER BY version_no DESC LIMIT ${limit}`, [deviceId]);
      return (rows as any[]).map(asSummary);
    },
    async find(deviceId, backupId) {
      const [rows] = await poolProvider().execute(`SELECT ${SUMMARY_COLS}, content_encrypted AS contentEncrypted FROM network_device_config_backups WHERE device_id = ? AND id = ? LIMIT 1`, [deviceId, backupId]);
      const row = (rows as any[])[0];
      return row ? { ...asSummary(row), contentEncrypted: String(row.contentEncrypted) } : null;
    },
    async insert(input) {
      const connection = await poolProvider().getConnection();
      try {
        await connection.beginTransaction();
        const [deviceRows] = await connection.execute("SELECT id FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' FOR UPDATE", [input.deviceId]);
        if (!Array.isArray(deviceRows) || !deviceRows.length) throw new ConfigBackupError('NETWORK_DEVICE_NOT_FOUND');
        const [existing] = await connection.execute(`SELECT ${SUMMARY_COLS} FROM network_device_config_backups WHERE device_id = ? AND content_sha256 = ? LIMIT 1 FOR UPDATE`, [input.deviceId, input.contentSha256]);
        const duplicate = (existing as any[])[0];
        let summary: ConfigBackupSummary;
        if (duplicate) {
          summary = asSummary(duplicate);
        } else {
          const [vRows] = await connection.execute('SELECT COALESCE(MAX(version_no), 0) + 1 AS nextVersion FROM network_device_config_backups WHERE device_id = ? FOR UPDATE', [input.deviceId]);
          const versionNo = Number((vRows as any[])[0]?.nextVersion ?? 1);
          const [result] = await connection.execute<ResultSetHeader>(
            `INSERT INTO network_device_config_backups (device_id, version_no, content_encrypted, content_sha256, source_protocol, collected_at, size_bytes, redaction_status, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [input.deviceId, versionNo, input.contentEncrypted, input.contentSha256, input.sourceProtocol, input.collectedAt, input.sizeBytes, input.redactionStatus, input.createdBy],
          );
          summary = { id: result.insertId, deviceId: input.deviceId, versionNo, contentSha256: input.contentSha256, sourceProtocol: input.sourceProtocol, collectedAt: input.collectedAt.toISOString(), sizeBytes: input.sizeBytes, redactionStatus: input.redactionStatus };
        }
        if (input.scheduledRun) {
          const [linked] = await connection.execute<ResultSetHeader>(
            `UPDATE network_config_backup_runs SET backup_id = ?, backup_audit_id = ? WHERE device_id = ? AND scheduled_date = ? AND backup_id IS NULL
             AND ((status = 'running' AND finished_at IS NULL) OR (status = 'failed' AND error_code = ?))`,
            [summary.id, input.scheduledRun.auditId, input.deviceId, input.scheduledRun.date, CONFIG_BACKUP_RESULT_UNCONFIRMED],
          );
          if (linked.affectedRows !== 1) throw new ConfigBackupError('CONFIG_BACKUP_STORE_UNAVAILABLE');
        }
        await connection.commit();
        return { created: !duplicate, summary };
      } catch (error) { await connection.rollback().catch(() => undefined); throw error; }
      finally { connection.release(); }
    },
  };
}

function redactConfiguration(content: string): { preview: string; status: ConfigBackupSummary['redactionStatus'] } {
  try {
    let changed = false;
    const preview = content.split(/(\r?\n)/).map((part) => {
      if (/^(\r?\n)$/.test(part)) return part;
      const match = /\b(password|passwd|secret|community|cipher|simple|authentication-key|privacy-key|private-key)\b/i.exec(part);
      if (!match) return part;
      changed = true;
      return `${part.slice(0, match.index + match[0].length)} <redacted>`;
    }).join('');
    return { preview, status: changed ? 'redacted' : 'unredacted' };
  } catch { return { preview: '', status: 'failed' }; }
}

function diffConfigurationLines(left: string, right: string): string {
  const before = left.split(/\r?\n/), after = right.split(/\r?\n/);
  let start = 0, beforeEnd = before.length, afterEnd = after.length;
  while (start < beforeEnd && start < afterEnd && before[start] === after[start]) start++;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) { beforeEnd--; afterEnd--; }
  const n = beforeEnd - start, m = afterEnd - start, changes: string[] = [];
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > 1_000_000) {
    for (let i = start; i < beforeEnd; i++) changes.push(`-${before[i]}`);
    for (let j = start; j < afterEnd; j++) changes.push(`+${after[j]}`);
    return changes.join('\n');
  }
  const w = m + 1, lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = before[start + i] === after[start + j] ? 1 + lcs[(i + 1) * w + j + 1] : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
  }
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && before[start + i] === after[start + j]) { i++; j++; }
    else if (i < n && (j === m || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) changes.push(`-${before[start + i++]}`);
    else changes.push(`+${after[start + j++]}`);
  }
  return changes.join('\n');
}

function stableFailure(error: unknown, fallback: ConfigBackupErrorCode = 'SSH_COMMAND_FAILED'): ConfigBackupError {
  if (error instanceof ConfigBackupError) return error;
  if (fallback !== 'SSH_COMMAND_FAILED') return new ConfigBackupError(fallback);
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : '';
  if (code === 'SSH_COMMAND_TIMEOUT' || /timeout/i.test(error instanceof Error ? error.message : '')) return new ConfigBackupError('SSH_COMMAND_TIMEOUT');
  return new ConfigBackupError(fallback);
}

function normalizeBackupTarget(value: unknown): ConfigBackupTarget | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>, id = Number(row.id), host = typeof row.host === 'string' ? row.host : '', sshPort = Number(row.sshPort ?? row.ssh_port);
  if (!Number.isSafeInteger(id) || id < 1 || !host || !Number.isInteger(sshPort)) return null;
  return { id, host, sshPort, vendor: typeof row.vendor === 'string' ? row.vendor : undefined, name: typeof row.name === 'string' ? row.name : undefined };
}

class DefaultSshTransport implements ConfigBackupSshTransport {
  async connect(input: Parameters<ConfigBackupSshTransport['connect']>[0]): Promise<ConfigBackupConnection> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      let settled = false;
      const rejectOnce = (error: unknown) => { if (!settled) { settled = true; reject(new ConfigBackupError('SSH_CONNECT_FAILED', { cause: error })); } };
      client.once('ready', () => { if (!settled) { settled = true; resolve({ exec: (cmd) => execOnClient(client, cmd), end: () => { client.end(); } }); } });
      client.once('error', rejectOnce);
      const hostVerifier = createCredentialSshHostVerifier(input.credentialType, input.hostKeyFingerprint, input.sshTrustMode);
      const cfg: ConnectConfig = {
        host: input.target.address, port: input.target.port, username: input.username, readyTimeout: input.readyTimeoutMs,
        ...(hostVerifier ? { hostVerifier: (key: Buffer) => { const v = hostVerifier(key) === true; input.onHostKeyCheck?.(v); return v; } } : {}),
        ...(input.credentialType === 'password' ? { password: input.credentialValue } : { privateKey: input.credentialValue }),
      };
      try { client.connect(cfg); } catch (error) { rejectOnce(error); }
    });
  }
}

export async function verifySshHostKey(input: SshHostKeyProbeInput, options: SshHostKeyProbeOptions = {}): Promise<{ verified: boolean }> {
  const target = await (options.authorizeTarget ?? authorizeNetworkDeviceTarget)({ host: input.host, port: input.port }, {
    allowedCidrs: options.targetPolicy?.allowedCidrs, allowedPorts: options.targetPolicy?.allowedPorts, production: options.targetPolicy?.production,
  });
  createCredentialSshHostVerifier(input.credentialType, input.hostKeyFingerprint, input.sshTrustMode);
  const fingerprint = normalizeOptionalSshHostKeyFingerprint(input.hostKeyFingerprint);
  let connection: ConfigBackupConnection | null = null, hostKeyVerified: boolean | undefined;
  try {
    connection = await (options.transport ?? new DefaultSshTransport()).connect({
      target, username: input.username, credentialType: input.credentialType, credentialValue: input.credentialValue,
      sshTrustMode: input.sshTrustMode, hostKeyFingerprint: fingerprint,
      onHostKeyCheck: (verified) => { hostKeyVerified = verified; }, readyTimeoutMs: options.readyTimeoutMs ?? 30_000,
    });
    return { verified: hostKeyVerified === true };
  } catch (error) {
    if (hostKeyVerified === false) throw new ConfigBackupError('SSH_HOST_KEY_MISMATCH', { cause: error });
    if (error instanceof ConfigBackupError) throw error;
    throw new ConfigBackupError('SSH_CONNECT_FAILED', { cause: error });
  } finally { try { await connection?.end(); } catch { /* best effort */ } }
}

export function execOnClient(client: Client, command: string): Promise<{ stdout: string; stderr?: string; exitCode?: number | null }> {
  return new Promise((resolve, reject) => {
    let settled = false, outputBytes = 0;
    const finish = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    const appendChunk = (channel: ClientChannel, cur: Buffer<ArrayBufferLike>, chunk: Buffer | string): Buffer<ArrayBufferLike> | null => {
      if (settled) return null;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (outputBytes + buf.byteLength > CONFIG_BACKUP_MAX_BYTES) {
        finish(() => reject(new ConfigBackupError('CONFIG_OUTPUT_LIMIT')));
        try { (channel as any).destroy?.(); } catch { /* best effort */ }
        try { (channel as any).close?.(); } catch { /* best effort */ }
        try { client.end(); } catch { /* best effort */ }
        return null;
      }
      outputBytes += buf.byteLength;
      return Buffer.concat([cur, buf]);
    };
    try {
      client.exec(command, (error: Error | undefined, channel?: ClientChannel) => {
        if (error || !channel) return finish(() => reject(new ConfigBackupError('SSH_COMMAND_FAILED', { cause: error })));
        let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0), stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        channel.on('data', (c: Buffer | string) => { const n = appendChunk(channel, stdout, c); if (n) stdout = n; });
        channel.stderr?.on('data', (c: Buffer | string) => { const n = appendChunk(channel, stderr, c); if (n) stderr = n; });
        channel.on('close', (exitCode?: number) => finish(() => resolve({ stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), exitCode: exitCode ?? null })));
        channel.on('error', (err: Error) => finish(() => reject(new ConfigBackupError('SSH_COMMAND_FAILED', { cause: err }))));
      });
    } catch (error) { finish(() => reject(new ConfigBackupError('SSH_COMMAND_FAILED', { cause: error }))); }
  });
}

export class ConfigBackupService {
  private readonly deviceService: ConfigBackupServiceOptions['deviceService'];
  private readonly store: ConfigBackupStore;
  private readonly transport: ConfigBackupSshTransport | ConfigBackupTransport;
  private readonly legacyMode: boolean;
  private readonly crypto: ConfigBackupCrypto;
  private readonly authorizeTarget: typeof authorizeNetworkDeviceTarget;
  private readonly clock: () => Date;
  private readonly commandTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly audit?: ConfigBackupServiceOptions['audit'];
  private readonly targetPolicy: ConfigBackupServiceOptions['targetPolicy'];
  private readonly inFlight = new Set<number>();

  constructor(options: ConfigBackupServiceOptions);
  constructor(store: ConfigBackupStore, transport: ConfigBackupTransport, crypto?: Partial<ConfigBackupCrypto>);
  constructor(optionsOrStore: ConfigBackupServiceOptions | ConfigBackupStore, legacyTransport?: ConfigBackupTransport, legacyCrypto: Partial<ConfigBackupCrypto> = {}) {
    this.legacyMode = !('deviceService' in optionsOrStore);
    const options: ConfigBackupServiceOptions = this.legacyMode ? {
      deviceService: {
        getDeviceById: async (id) => (optionsOrStore as ConfigBackupStore).getTarget?.(id) ?? null,
        getCredentials: async (id) => (optionsOrStore as ConfigBackupStore).getCredentials?.(id) ?? null,
      },
      store: optionsOrStore as ConfigBackupStore,
    } : optionsOrStore as ConfigBackupServiceOptions;
    this.store = options.store ?? createSqlStore();
    this.deviceService = options.deviceService;
    this.transport = this.legacyMode ? legacyTransport! : (options.transport ?? new DefaultSshTransport());
    this.crypto = { encrypt: legacyCrypto.encrypt ?? encryptData, decrypt: legacyCrypto.decrypt ?? decryptData };
    this.authorizeTarget = options.authorizeTarget ?? authorizeNetworkDeviceTarget;
    this.clock = options.clock ?? (() => new Date());
    this.commandTimeoutMs = Number.isInteger(options.commandTimeoutMs) && options.commandTimeoutMs! >= 1_000 ? options.commandTimeoutMs! : 30_000;
    this.maxOutputBytes = Number.isInteger(options.maxOutputBytes) && options.maxOutputBytes! > 0 && options.maxOutputBytes! <= CONFIG_BACKUP_MAX_BYTES ? options.maxOutputBytes! : CONFIG_BACKUP_MAX_BYTES;
    this.audit = options.audit ?? (this.legacyMode ? undefined : defaultConfigBackupAudit);
    this.targetPolicy = options.targetPolicy;
  }

  async recordAudit(event: ConfigBackupAuditEvent): Promise<void> { await this.audit?.(event); }

  private async prepareSshAccess(deviceId: number, setStage?: (stage: ConfigBackupErrorCode) => void) {
    const device = normalizeBackupTarget(await this.deviceService.getDeviceById(deviceId));
    if (!device) throw new ConfigBackupError('NETWORK_DEVICE_NOT_FOUND');
    const commands = backupCommands(device.vendor);
    let target: AuthorizedNetworkDeviceTarget;
    try {
      target = await this.authorizeTarget({ host: device.host, port: device.sshPort }, {
        allowedCidrs: this.targetPolicy?.allowedCidrs, allowedPorts: this.targetPolicy?.allowedPorts, production: this.targetPolicy?.production,
      });
    } catch (error) { throw new ConfigBackupError('SSH_TARGET_DENIED', { cause: error }); }
    setStage?.('SSH_CREDENTIAL_READ_FAILED');
    const credentials = await this.deviceService.getCredentials(deviceId, 'ssh');
    if (!credentials || credentials.protocol !== 'ssh' || !credentials.credentialValue || !credentials.credentialType) {
      throw new ConfigBackupError('SSH_CREDENTIAL_REQUIRED');
    }
    let fingerprint: string | undefined;
    try {
      createCredentialSshHostVerifier(credentials.credentialType, credentials.hostKeyFingerprint, credentials.sshTrustMode);
      fingerprint = normalizeOptionalSshHostKeyFingerprint(credentials.hostKeyFingerprint);
    } catch (error) {
      if (this.legacyMode && error instanceof Error && error.message) throw error;
      throw new ConfigBackupError('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
    }
    return { device, commands, target, credentials, fingerprint };
  }

  async capture(deviceId: number, actorId: number | null = null): Promise<any> {
    if (!this.legacyMode) {
      try {
        const res = await this.collect(deviceId, actorId);
        return { success: true, backup: { ...res.summary, preview: res.preview }, duplicate: res.deduplicated };
      } catch (error) {
        if (error instanceof ConfigBackupSavedAuditError) {
          return { success: false, error: error.code, backupSaved: true, retryable: false, backup: error.result.summary, duplicate: error.result.deduplicated };
        }
        return { success: false, error: error instanceof ConfigBackupError ? error.code : 'CONFIG_BACKUP_FAILED' };
      }
    }
    try {
      const { commands, target, credentials, fingerprint } = await this.prepareSshAccess(deviceId);
      const res = await (this.transport as ConfigBackupTransport).collect({
        host: target.address, port: target.port, username: credentials.username, credentialType: credentials.credentialType!,
        credentialValue: credentials.credentialValue!, sshTrustMode: credentials.sshTrustMode, hostKeyFingerprint: fingerprint,
        commands, timeoutMs: this.commandTimeoutMs, maxOutputBytes: this.maxOutputBytes,
      });
      const content = res.stdout ?? '';
      if (res.truncated || Buffer.byteLength(content, 'utf8') > this.maxOutputBytes) return { success: false, error: 'CONFIG_OUTPUT_LIMIT' };
      if (!content) return { success: false, error: 'CONFIG_EMPTY' };
      const hash = createHash('sha256').update(content).digest('hex'), redacted = redactConfiguration(content);
      const duplicate = await this.store.findByHash?.(deviceId, hash);
      if (duplicate) return { success: true, duplicate: true, backup: { ...duplicate, preview: redacted.preview.slice(0, 64 * 1024) } };
      const record = {
        deviceId, versionNo: await this.store.nextVersion?.(deviceId) ?? 1, contentEncrypted: this.crypto.encrypt(content),
        contentSha256: hash, sourceProtocol: 'ssh' as const, collectedAt: this.clock().toISOString(),
        sizeBytes: Buffer.byteLength(content), redactionStatus: redacted.status, createdBy: actorId ?? null,
      };
      return { success: true, backup: { ...(await this.store.save?.(record) ?? record), preview: redacted.preview.slice(0, 64 * 1024) } };
    } catch (error) {
      const code = error instanceof ConfigBackupError ? error.code
        : error && typeof error === 'object' && 'code' in error ? String((error as any).code)
          : error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'CONFIG_BACKUP_FAILED';
      return { success: false, error: code };
    }
  }

  async collect(deviceId: number, actorId: number | null = null, scheduledDate?: string): Promise<ConfigBackupResult> {
    if (this.inFlight.has(deviceId)) throw new ConfigBackupError('SSH_COMMAND_FAILED');
    this.inFlight.add(deviceId);
    let connection: ConfigBackupConnection | null = null, failureStage: ConfigBackupErrorCode = 'CONFIG_BACKUP_STORE_UNAVAILABLE';
    try {
      const { commands, target, credentials, fingerprint } = await this.prepareSshAccess(deviceId, (s) => { failureStage = s; });
      failureStage = 'SSH_CONNECT_FAILED';
      let hostKeyVerified: boolean | undefined;
      try {
        connection = await (this.transport as ConfigBackupSshTransport).connect({
          target, username: credentials.username, credentialType: credentials.credentialType!, credentialValue: credentials.credentialValue!,
          sshTrustMode: credentials.sshTrustMode, hostKeyFingerprint: fingerprint,
          onHostKeyCheck: (v) => { hostKeyVerified = v; }, readyTimeoutMs: this.commandTimeoutMs,
        });
      } catch (error) {
        if (hostKeyVerified === false) throw new ConfigBackupError('SSH_HOST_KEY_MISMATCH', { cause: error });
        throw error;
      }
      failureStage = 'SSH_COMMAND_FAILED';
      const content = await this.runFixedCommands(connection, commands);
      const sizeBytes = Buffer.byteLength(content, 'utf8');
      if (sizeBytes === 0) throw new ConfigBackupError('CONFIG_EMPTY');
      const digest = createHash('sha256').update(content, 'utf8').digest('hex'), redaction = redactConfiguration(content);
      failureStage = 'CONFIG_BACKUP_STORE_UNAVAILABLE';
      const scheduledRun = scheduledDate === undefined ? undefined : { date: scheduledDate, auditId: randomUUID() };
      const { summary, created } = await this.store.insert!({
        deviceId, contentEncrypted: this.crypto.encrypt(content), contentSha256: digest, sourceProtocol: 'ssh',
        collectedAt: this.clock(), sizeBytes, redactionStatus: redaction.status, createdBy: actorId, ...(scheduledRun && { scheduledRun }),
      });
      const result = { summary, preview: redaction.preview.slice(0, 64 * 1024), deduplicated: !created };
      try { await this.recordAudit({ action: 'collect', deviceId, backupId: summary.id, contentSha256: digest, sizeBytes, actorId, ...(scheduledRun && { auditId: scheduledRun.auditId }) }); }
      catch (error) { throw new ConfigBackupSavedAuditError(result, error); }
      return result;
    } catch (error) {
      const stable = stableFailure(error, failureStage);
      if (stable instanceof ConfigBackupSavedAuditError) throw stable;
      await Promise.resolve(this.recordAudit({ action: 'failed', deviceId, reason: stable.code, actorId })).catch(() => undefined);
      throw stable;
    } finally {
      this.inFlight.delete(deviceId);
      try { await connection?.end(); } catch { /* best effort */ }
    }
  }

  async list(deviceId: number, limit = 100): Promise<ConfigBackupSummary[]> {
    if (!Number.isSafeInteger(deviceId) || deviceId < 1) throw new ConfigBackupError('NETWORK_DEVICE_NOT_FOUND');
    return this.store.list!(deviceId, Math.max(1, Math.min(100, Math.floor(limit))));
  }

  async get(deviceId: number, backupId: number, includeContent = false, actorId: number | null = null): Promise<(ConfigBackupSummary & { preview?: string; content?: string }) | null> {
    const backup = await this.store.find!(deviceId, backupId);
    if (!backup) return null;
    const content = this.crypto.decrypt(backup.contentEncrypted);
    if (!includeContent) return { ...backup, preview: redactConfiguration(content).preview.slice(0, 64 * 1024) };
    await this.recordAudit({ action: 'read_raw', deviceId, backupId, contentSha256: backup.contentSha256, sizeBytes: backup.sizeBytes, actorId });
    return { ...backup, content };
  }

  async diff(deviceId: number, fromId: number, toId = fromId): Promise<any> {
    const [from, to] = await Promise.all([this.get(deviceId, fromId, false), this.get(deviceId, toId, false)]);
    const fail = (code: ConfigBackupErrorCode) => { if (this.legacyMode) return { success: false, error: code }; throw new ConfigBackupError(code); };
    if (!from || !to) return fail('CONFIG_BACKUP_NOT_FOUND');
    const left = String(from.preview ?? ''), right = String(to.preview ?? '');
    if (Buffer.byteLength(left, 'utf8') > CONFIG_BACKUP_DIFF_MAX_BYTES || Buffer.byteLength(right, 'utf8') > CONFIG_BACKUP_DIFF_MAX_BYTES) return fail('CONFIG_BACKUP_DIFF_LIMIT');
    const diff = diffConfigurationLines(left, right);
    return this.legacyMode ? { success: true, fromId, toId, diff } : { fromId, toId, diff };
  }

  private async runFixedCommands(connection: ConfigBackupConnection, commands: readonly string[]): Promise<string> {
    let output = '';
    for (const command of commands) {
      const result = await this.withTimeout(connection.exec(command), this.commandTimeoutMs);
      if (result.exitCode != null && result.exitCode !== 0) throw new ConfigBackupError('SSH_COMMAND_FAILED');
      if (command === commands[1]) output += result.stdout ?? '';
      if (Buffer.byteLength(output, 'utf8') > this.maxOutputBytes) throw new ConfigBackupError('CONFIG_OUTPUT_LIMIT');
    }
    return output;
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try { return await Promise.race([promise, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new ConfigBackupError('SSH_COMMAND_TIMEOUT')), timeoutMs); })]); }
    finally { if (timer) clearTimeout(timer); }
  }
}

export const configBackupService = new ConfigBackupService({ deviceService: networkDeviceDatabaseService });
