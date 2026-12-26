/** Irreversible lost-encryption-key rotation: invalidates unreadable credentials, disables dependent automation, and writes a mode-0600 SHA-256 fingerprint audit. */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireEncryptionKey } from '../../apps/db-ops-api/src/config/security-config.js';
import { LOST_KEY_ROTATION_SENTINEL } from '../../apps/db-ops-api/src/credential-rotation.js';

const CONFIRMATION = 'CONFIRM_LOST_KEY_ROTATION';
const INVOCATION_ONLY_KEYS = new Set(['SLIDE_ROTATE_LOST_ENCRYPTION_KEY', 'ENCRYPTION_KEY']);
export const REFUSAL_MESSAGE = 'Refusing lost-key rotation: this invocation must set SLIDE_ROTATE_LOST_ENCRYPTION_KEY and ENCRYPTION_KEY before the project env file is loaded.';
export const USAGE = 'Usage: rotate-lost-encryption-key.ts [--env-file <path>]';

export interface InvocationSecrets { confirmation: string | undefined; encryptionKey: string | undefined; }

export const captureInvocationSecrets = (env: Record<string, string | undefined>): InvocationSecrets =>
  ({ confirmation: env.SLIDE_ROTATE_LOST_ENCRYPTION_KEY, encryptionKey: env.ENCRYPTION_KEY });

export const invocationIsAuthorized = (s: InvocationSecrets): s is { confirmation: string; encryptionKey: string } =>
  s.confirmation === CONFIRMATION && typeof s.encryptionKey === 'string' && s.encryptionKey.length > 0;

export const defaultProjectEnvFile = (scriptDir = import.meta.dirname): string => resolve(scriptDir, '../../apps/db-ops-api/.env');

export function parseRecoveryArgs(argv: readonly string[], scriptDir = import.meta.dirname): { envFile: string } {
  const args = argv.slice(2);
  if (args.length === 0) return { envFile: defaultProjectEnvFile(scriptDir) };
  if (args.length === 2 && args[0] === '--env-file' && args[1] && !args[1].startsWith('-')) return { envFile: resolve(args[1]) };
  throw new Error(USAGE);
}

export function projectEnvAssignments(text: string, current: Record<string, string | undefined>): Record<string, string> {
  const assigned: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!match) continue;
    const key = match[1];
    if (!key || INVOCATION_ONLY_KEYS.has(key) || current[key] !== undefined || assigned[key] !== undefined) continue;
    assigned[key] = match[2] ?? '';
  }
  return assigned;
}

function stableJsonValue(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return value.toString('hex');
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, stableJsonValue(v)]));
  }
  return value;
}

export function fingerprint(value: unknown): string {
  const content = Buffer.isBuffer(value) ? value.toString('hex')
    : value !== null && typeof value === 'object' ? JSON.stringify(stableJsonValue(value)) : String(value ?? '');
  return createHash('sha256').update(content).digest('hex');
}

function auditPath(): string {
  if (process.env.SLIDE_CREDENTIAL_ROTATION_AUDIT_PATH) return resolve(process.env.SLIDE_CREDENTIAL_ROTATION_AUDIT_PATH);
  let home: string;
  try { home = homedir() || userInfo().homedir; }
  catch { throw new Error('Cannot determine the recovery audit directory: OS user home is unavailable; set SLIDE_CREDENTIAL_ROTATION_AUDIT_PATH explicitly.'); }
  if (!home.trim()) throw new Error('Cannot determine the recovery audit directory: OS user home is empty; set SLIDE_CREDENTIAL_ROTATION_AUDIT_PATH explicitly.');
  return resolve(home, '.config/slide/recovery/lost-encryption-key-rotation.json');
}

function pinInvocationSecrets(secrets: { confirmation: string; encryptionKey: string }): void {
  process.env.SLIDE_ROTATE_LOST_ENCRYPTION_KEY = secrets.confirmation;
  process.env.ENCRYPTION_KEY = secrets.encryptionKey;
}

async function main(): Promise<void> {
  const invocation = captureInvocationSecrets(process.env);
  const { envFile } = parseRecoveryArgs(process.argv);
  if (!invocationIsAuthorized(invocation)) throw new Error(REFUSAL_MESSAGE);
  requireEncryptionKey(invocation.encryptionKey);
  const envText = await readFile(envFile, 'utf8');
  for (const [key, value] of Object.entries(projectEnvAssignments(envText, process.env))) process.env[key] = value;
  pinInvocationSecrets(invocation);
  const path = auditPath();
  const dbConfig = {
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', database: process.env.DB_NAME || 'db_ops_ai',
  };
  process.env.DOTENV_CONFIG_PATH = envFile;
  const dbConnection = await import('../../apps/db-ops-api/src/db-connection.js');
  const mysql = await import('../../apps/db-ops-api/node_modules/mysql2/promise.js');
  pinInvocationSecrets(invocation);
  const instanceSentinel = dbConnection.encryptData(LOST_KEY_ROTATION_SENTINEL, invocation.encryptionKey);
  const serverSentinel = dbConnection.encryptData(LOST_KEY_ROTATION_SENTINEL, invocation.encryptionKey);
  const db = await mysql.createConnection(dbConfig);
  try {
    const [instanceRows] = await db.query<Array<{ id: number; password_encrypted: string; connection_string: string | null }>>('SELECT id, password_encrypted, connection_string FROM database_instances ORDER BY id');
    const [serverRows] = await db.query<Array<{ id: number; credential_encrypted: string }>>('SELECT id, credential_encrypted FROM servers ORDER BY id');
    const [providerRows] = await db.query<Array<{ id: number; api_key_encrypted: string | null }>>('SELECT id, api_key_encrypted FROM llm_providers ORDER BY id');
    const [channelRows] = await db.query<Array<{ id: number; config: unknown; enabled: number }>>('SELECT id, config, enabled FROM notification_channels ORDER BY id');
    const [deviceRows] = await db.query<Array<{ id: number; collection_enabled: number }>>('SELECT id, collection_enabled FROM network_devices ORDER BY id');
    const [networkRows] = await db.query<Array<{ device_id: number; protocol: string; credential_encrypted: string | null; auth_secret_encrypted: string | null; privacy_secret_encrypted: string | null; community_encrypted: string | null }>>('SELECT device_id, protocol, credential_encrypted, auth_secret_encrypted, privacy_secret_encrypted, community_encrypted FROM network_device_credentials ORDER BY device_id, protocol');
    const [referenceRows] = await db.query<Array<{ ref_id: string; status: string; secret_encrypted: string }>>('SELECT ref_id, status, secret_encrypted FROM agent_credential_references ORDER BY ref_id');
    const audit = {
      kind: 'lost-encryption-key-rotation', createdAt: new Date().toISOString(), irreversible: true,
      entries: {
        networkDevices: deviceRows.map((r) => ({ id: r.id, collectionEnabled: Boolean(r.collection_enabled) })),
        networkCredentials: networkRows.map((r) => ({ deviceId: r.device_id, protocol: r.protocol, ciphertextFingerprints: [r.credential_encrypted, r.auth_secret_encrypted, r.privacy_secret_encrypted, r.community_encrypted].map(fingerprint) })),
        agentReferences: referenceRows.map((r) => ({ referenceFingerprint: fingerprint(r.ref_id), status: r.status, ciphertextFingerprint: fingerprint(r.secret_encrypted) })),
        instances: instanceRows.map((r) => ({ id: r.id, ciphertextFingerprint: fingerprint(r.password_encrypted), connectionStringFingerprint: fingerprint(r.connection_string) })),
        servers: serverRows.map((r) => ({ id: r.id, ciphertextFingerprint: fingerprint(r.credential_encrypted) })),
        providers: providerRows.map((r) => ({ id: r.id, ciphertextFingerprint: fingerprint(r.api_key_encrypted) })),
        channels: channelRows.map((r) => ({ id: r.id, configFingerprint: fingerprint(r.config), enabled: Boolean(r.enabled) })),
      },
    };
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, `${JSON.stringify(audit, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });

    await db.beginTransaction();
    try {
      await db.execute("UPDATE database_instances SET password_encrypted = ?, connection_string = NULL, status = 'inactive', health_status = 'unknown'", [instanceSentinel]);
      await db.execute("UPDATE servers SET credential_encrypted = ?, collection_enabled = 0, status = 'offline', host_key_fingerprint = NULL", [serverSentinel]);
      await db.execute("UPDATE llm_providers SET api_key_encrypted = NULL, enabled = CASE WHEN deployment_type = 'local' THEN enabled ELSE 0 END, is_default = CASE WHEN deployment_type = 'local' THEN is_default ELSE 0 END");
      let backupExists = true;
      try { await db.query('SELECT 1 FROM llm_providers_backup LIMIT 0'); }
      catch (error) { if ((error as { code?: string })?.code !== 'ER_NO_SUCH_TABLE') throw error; backupExists = false; }
      if (backupExists) await db.execute('UPDATE llm_providers_backup SET api_key_encrypted = NULL');
      const secretPaths = "'$.secret', '$.secret_encrypted', '$.password', '$.password_encrypted', '$.oauth2_refresh_token', '$.oauth2_refresh_token_encrypted', '$.token', '$.apiKey'";
      await db.execute(`UPDATE notification_channels SET enabled = CASE WHEN JSON_CONTAINS_PATH(config, 'one', ${secretPaths}) THEN 0 ELSE enabled END, config = JSON_REMOVE(config, ${secretPaths})`);
      await db.execute("UPDATE network_devices SET collection_enabled = 0, status = 'unknown'");
      await db.execute('UPDATE network_device_credentials SET credential_encrypted = ?, auth_secret_encrypted = NULL, privacy_secret_encrypted = NULL, community_encrypted = NULL', [instanceSentinel]);
      await db.execute("UPDATE agent_credential_references SET status = 'revoked' WHERE status = 'active'");
      await db.commit();
    } catch (error) { await db.rollback(); throw error; }
    console.log(JSON.stringify({
      rotated: true, auditPath: path,
      invalidated: { networkDevices: deviceRows.length, networkCredentials: networkRows.length, agentReferences: referenceRows.filter((r) => r.status === 'active').length, instances: instanceRows.length, servers: serverRows.length, providers: providerRows.length, channels: channelRows.length },
    }));
  } finally { await db.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
}
