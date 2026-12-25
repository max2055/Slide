import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOST_KEY_ROTATION_SENTINEL } from '../credential-rotation.js';
import { encryptData } from '../db-connection.js';
import { publicInstanceDto, publicNetworkDeviceDto, publicNotificationDto, publicServerDto } from './public-dto.js';

const encKey = '0123456789abcdef'.repeat(4);
const altKey = 'fedcba9876543210'.repeat(4);

function legacyEncrypt(value: string): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(encKey.slice(0, 32)), iv);
  return `${iv.toString('hex')}:${cipher.update(value, 'utf8', 'hex')}${cipher.final('hex')}`;
}

const inst = (overrides: Record<string, unknown>) => publicInstanceDto({
  username: 'app', health_status: 'healthy', health_score: 100, status: 'active', ...overrides,
});

afterEach(() => { vi.unstubAllEnvs(); });

describe('public response DTOs', () => {
  it('removes encrypted instance credentials and connection strings', () => {
    const dto = publicInstanceDto({ id: 1, host: 'db.example.com', password_encrypted: 'ciphertext', connection_string: 'mysql://root:secret@db' });
    expect(dto).toMatchObject({ id: 1, hasCredential: true, credentialUsable: false, credentialVersion: 1 });
    expect(dto).not.toHaveProperty('password_encrypted');
    expect(dto).not.toHaveProperty('connection_string');
  });

  it('distinguishes usable, unsaved, undecryptable, and rotation-required instance credentials without leaking secrets', () => {
    vi.stubEnv('ENCRYPTION_KEY', encKey);
    const cases: Array<[Record<string, unknown>, Record<string, unknown>, string?]> = [
      [{ id: 13, password_encrypted: encryptData('valid-secret', encKey), health_score: 95 },
        { hasCredential: true, credentialUsable: true, credentialVersion: 1, health_status: 'healthy', health_score: 95 }, 'valid-secret'],
      [{ id: 14, username: '', password_encrypted: '', health_score: 95 },
        { hasCredential: false, credentialUsable: false, credentialVersion: 0, health_status: 'unknown', health_score: 0 }],
      [{ id: 15, password_encrypted: encryptData('wrong-key-secret', altKey), health_score: 95 },
        { hasCredential: true, credentialUsable: false, credentialVersion: 1, health_status: 'unknown', health_score: 0 }, 'wrong-key-secret'],
      [{ id: 16, password_encrypted: encryptData(LOST_KEY_ROTATION_SENTINEL, encKey), health_score: 95 },
        { hasCredential: true, credentialUsable: false, credentialVersion: 1, health_status: 'unknown', health_score: 0 }, LOST_KEY_ROTATION_SENTINEL],
    ];
    for (const [input, expected, forbidden] of cases) {
      const dto = inst(input);
      expect(dto).toMatchObject(expected);
      if (forbidden) expect(JSON.stringify(dto)).not.toContain(forbidden);
    }
  });

  it.each([
    ['no credentials', false, { id: 5, username: undefined, password_encrypted: '', health_status: 'unknown', status: undefined }, { hasCredential: false, health_status: 'unknown', health_score: 0 }],
    ['error health state', true, { id: 6, password_encrypted: () => encryptData('secret', encKey), health_status: 'error', status: undefined }, { hasCredential: true, health_status: 'error', health_score: 0 }],
    ['lifecycle error', true, { id: 12, password_encrypted: () => encryptData('secret', encKey), status: 'error' }, { health_status: 'error', health_score: 0 }],
    ['legacy encrypted empty', true, { id: 7, password_encrypted: () => legacyEncrypt('') }, { hasCredential: false, credentialVersion: 0, health_score: 0 }],
    ['v2 encrypted empty', true, { id: 8, password_encrypted: () => encryptData('', encKey) }, { hasCredential: false, credentialVersion: 0, health_score: 0 }],
    ['blank username', false, { id: 9, username: '  ', password_encrypted: 'ciphertext' }, { hasCredential: true, health_status: 'unknown', health_score: 0 }],
    ['opaque ciphertext', false, { id: 10, password_encrypted: 'opaque-ciphertext' }, { hasCredential: true, credentialVersion: 1, health_status: 'unknown', health_score: 0 }],
    ['stale healthy with unavailable cred', false, { id: 11, password_encrypted: 'opaque-ciphertext' }, { hasCredential: true, health_status: 'unknown', health_score: 0 }],
  ] as const)('normalizes instance health and credential flags for %s', (_label, stubKey, overrides, expected) => {
    if (stubKey) vi.stubEnv('ENCRYPTION_KEY', encKey);
    const resolved = { ...overrides, password_encrypted: typeof overrides.password_encrypted === 'function' ? overrides.password_encrypted() : overrides.password_encrypted };
    expect(inst(resolved)).toMatchObject(expected);
  });

  it('removes encrypted SSH credentials and distinguishes usable, unsaved, undecryptable, and rotation-required states', () => {
    vi.stubEnv('ENCRYPTION_KEY', encKey);
    const opaque = publicServerDto({ id: 2, host: 'ssh.example.com', credential_encrypted: 'ciphertext', credential_value: 'must-not-leak' });
    expect(opaque).toMatchObject({ id: 2, hasCredential: true, credentialUsable: false, credentialVersion: 1 });
    expect(opaque).not.toHaveProperty('credential_encrypted');
    expect(opaque).not.toHaveProperty('credential_value');
    expect(JSON.stringify(opaque)).not.toContain('must-not-leak');

    const synPass = ['synthetic', 'ssh', 'val'].join('-');
    const synKey = ['synthetic', 'pem', 'material'].join('-');
    const enc = (val: unknown, k = encKey) => encryptData(typeof val === 'string' ? val : JSON.stringify(val), k);
    const cases: Array<[Record<string, unknown>, Record<string, unknown>, string?]> = [
      [{ id: 21, host: 'ssh-pwd.example.com', credential_type: 'password', credential_encrypted: enc({ username: 'ops', password: synPass }) },
        { id: 21, hasCredential: true, credentialUsable: true, credentialVersion: 1 }, synPass],
      [{ id: 22, host: 'ssh-key.example.com', credential_type: 'key', credential_encrypted: enc({ username: 'ops', privateKey: synKey }) },
        { id: 22, hasCredential: true, credentialUsable: true, credentialVersion: 1 }, synKey],
      [{ id: 23, host: 'ssh-empty.example.com', credential_type: 'password', credential_encrypted: '' },
        { id: 23, hasCredential: false, credentialUsable: false, credentialVersion: 0 }],
      [{ id: 24, host: 'ssh-corrupt.example.com', credential_type: 'password', credential_encrypted: enc({ username: 'ops', password: synPass }, altKey) },
        { id: 24, hasCredential: true, credentialUsable: false, credentialVersion: 1 }],
      [{ id: 25, host: 'ssh-rot-1.example.com', credential_type: 'password', credential_encrypted: enc(LOST_KEY_ROTATION_SENTINEL) },
        { id: 25, hasCredential: true, credentialUsable: false, credentialVersion: 1 }],
      [{ id: 26, host: 'ssh-rot-2.example.com', credential_type: 'key', credential_encrypted: enc({ username: 'ops', privateKey: LOST_KEY_ROTATION_SENTINEL }) },
        { id: 26, hasCredential: true, credentialUsable: false, credentialVersion: 1 }],
      [{ id: 27, host: 'ssh-mismatch.example.com', credential_type: 'key', credential_encrypted: enc({ username: 'ops', password: synPass }) },
        { id: 27, hasCredential: true, credentialUsable: false, credentialVersion: 1 }],
    ];
    for (const [input, expected, forbidden] of cases) {
      const dto = publicServerDto(input);
      expect(dto).toMatchObject(expected);
      if (forbidden) expect(JSON.stringify(dto)).not.toContain(forbidden);
    }
  });

  it('removes network device credential material while preserving presence flags', () => {
    const dto = publicNetworkDeviceDto({
      id: 3, host: '192.0.2.10', credential_encrypted: 'ssh-cipher', auth_secret_encrypted: 'auth-cipher',
      privacy_secret_encrypted: 'priv-cipher', has_snmp_credential: 1, has_ssh_credential: 1,
    });
    expect(dto).toMatchObject({ hasSnmpCredential: true, hasSshCredential: true, collection_enabled: false });
    expect(JSON.stringify(dto)).not.toContain('cipher');
  });

  it('uses an allowlist so joined/camelCase secret fields and backup content cannot leak', () => {
    const dto = publicNetworkDeviceDto({
      id: 4, name: 'edge-2', host: '192.0.2.11', collectionEnabled: true, credentialEncrypted: 'ssh-cipher',
      authSecret: 'snmp-auth', privacySecret: 'snmp-privacy', privateKeyEncrypted: 'key-cipher',
      contentEncrypted: 'backup-cipher', content: 'raw-config', arbitraryInternalValue: 'must-not-cross-boundary', hasSnmpCredential: true,
    });
    expect(dto).toMatchObject({ id: 4, name: 'edge-2', collection_enabled: true, hasSnmpCredential: true });
    expect(Object.keys(dto)).not.toContain('credentialEncrypted');
    expect(Object.keys(dto)).not.toContain('content');
    expect(JSON.stringify(dto)).not.toMatch(/cipher|snmp-auth|snmp-privacy|raw-config|must-not-cross-boundary/);
  });

  it('redacts notification credentials and webhook paths', () => {
    const dto = publicNotificationDto({ id: 3, config: {
      webhook_url: 'https://hooks.example.com/private-token', secret: 'secret-value',
      secret_encrypted: 'encrypted-webhook-secret', password_encrypted: 'encrypted-smtp-password',
    } });
    expect(dto).toMatchObject({ config: { endpoint: 'https://hooks.example.com', hasCredential: true } });
    for (const forbidden of ['secret-value', 'encrypted-webhook-secret', 'private-token', 'encrypted-smtp-password']) {
      expect(JSON.stringify(dto)).not.toContain(forbidden);
    }
  });
});

it('MAX-590 never returns encrypted URLs, unknown aliases, or credentials owned by another channel type', () => {
  const dto = publicNotificationDto({ id: 7, type: 'webhook', config: {
    webhook_url_encrypted: 'sentinel-cipher', secret_encrypted: 'sentinel-signature', password: 'sentinel-password',
    oauth2_refresh_token_encrypted: 'sentinel-refresh', alternateURL: 'sentinel-alias',
  } });
  expect(dto.config).toMatchObject({ hasWebhook: true, hasCredential: true });
  expect(JSON.stringify(dto)).not.toContain('sentinel');
});

it('strips all 9 raw hertzbeat_* columns including owner_key and projects summary DTO', () => {
  const rawCols = {
    hertzbeat_monitor_id: 99, hertzbeat_app: 'mysql', hertzbeat_sync_status: 'synced',
    hertzbeat_owner_key: 'internal-owner-uuid-must-not-leak', hertzbeat_collection_interval: 60,
    hertzbeat_monitor_host: 'host.docker.internal', hertzbeat_monitor_port: 3306,
    hertzbeat_bound_at_ms: 1700000000000, hertzbeat_last_error: null,
  };
  const instDto = publicInstanceDto({ id: 1, name: 'orders', ...rawCols });
  const srvDto = publicServerDto({ id: 2, host: '192.0.2.2', port: 22, ...rawCols, hertzbeat_owner_key: null });
  const netDto = publicNetworkDeviceDto({ id: 3, name: 'sw1', host: '192.0.2.3', ...rawCols });

  for (const dto of [instDto, srvDto, netDto]) {
    for (const key of Object.keys(rawCols)) expect(dto).not.toHaveProperty(key);
    expect(JSON.stringify(dto)).not.toContain('internal-owner-uuid-must-not-leak');
  }
  expect((instDto as Record<string, unknown>).hertzbeat).toMatchObject({
    monitorId: 99, app: 'mysql', syncStatus: 'synced', ownership: 'managed',
    collectionInterval: 60, monitorHost: 'host.docker.internal', monitorPort: 3306, lastError: null,
  });
  expect((srvDto as Record<string, unknown>).hertzbeat).toMatchObject({ ownership: 'adopted' });
});
