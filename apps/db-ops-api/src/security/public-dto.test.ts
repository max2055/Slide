import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOST_KEY_ROTATION_SENTINEL } from '../credential-rotation.js';
import { encryptData } from '../db-connection.js';
import { publicInstanceDto, publicNetworkDeviceDto, publicNotificationDto, publicServerDto } from './public-dto.js';

const encryptionKey = '0123456789abcdef'.repeat(4);

function legacyEncrypt(value: string): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(encryptionKey.slice(0, 32)), iv);
  return `${iv.toString('hex')}:${cipher.update(value, 'utf8', 'hex')}${cipher.final('hex')}`;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('public response DTOs', () => {
  it('removes encrypted instance credentials and connection strings', () => {
    const dto = publicInstanceDto({ id: 1, host: 'db.example.com', password_encrypted: 'ciphertext', connection_string: 'mysql://root:secret@db' });
    expect(dto).toMatchObject({ id: 1, hasCredential: true, credentialUsable: false, credentialVersion: 1 });
    expect(dto).not.toHaveProperty('password_encrypted');
    expect(dto).not.toHaveProperty('connection_string');
  });

  it('distinguishes usable, unsaved, undecryptable, and rotation-required instance credentials without leaking secrets', () => {
    vi.stubEnv('ENCRYPTION_KEY', encryptionKey);
    const otherKey = 'fedcba9876543210'.repeat(4);
    const usable = publicInstanceDto({
      id: 13,
      username: 'app',
      password_encrypted: encryptData('valid-secret', encryptionKey),
      health_status: 'healthy',
      health_score: 95,
      status: 'active',
    });
    expect(usable).toMatchObject({ hasCredential: true, credentialUsable: true, credentialVersion: 1, health_status: 'healthy', health_score: 95 });
    expect(JSON.stringify(usable)).not.toContain('valid-secret');

    const unsaved = publicInstanceDto({
      id: 14,
      username: '',
      password_encrypted: '',
      health_status: 'healthy',
      health_score: 95,
      status: 'active',
    });
    expect(unsaved).toMatchObject({ hasCredential: false, credentialUsable: false, credentialVersion: 0, health_status: 'unknown', health_score: 0 });

    const undecryptable = publicInstanceDto({
      id: 15,
      username: 'app',
      password_encrypted: encryptData('wrong-key-secret', otherKey),
      health_status: 'healthy',
      health_score: 95,
      status: 'active',
    });
    expect(undecryptable).toMatchObject({ hasCredential: true, credentialUsable: false, credentialVersion: 1, health_status: 'unknown', health_score: 0 });
    expect(JSON.stringify(undecryptable)).not.toContain('wrong-key-secret');

    const rotationRequired = publicInstanceDto({
      id: 16,
      username: 'app',
      password_encrypted: encryptData(LOST_KEY_ROTATION_SENTINEL, encryptionKey),
      health_status: 'healthy',
      health_score: 95,
      status: 'active',
    });
    expect(rotationRequired).toMatchObject({ hasCredential: true, credentialUsable: false, credentialVersion: 1, health_status: 'unknown', health_score: 0 });
    expect(JSON.stringify(rotationRequired)).not.toContain(LOST_KEY_ROTATION_SENTINEL);
  });

  it('does not expose a stale healthy score for an instance without credentials', () => {
    const dto = publicInstanceDto({
      id: 5,
      password_encrypted: '',
      health_status: 'unknown',
      health_score: 100,
    });

    expect(dto).toMatchObject({ hasCredential: false, health_status: 'unknown', health_score: 0 });
  });

  it('does not expose a stale healthy score for an instance in an error health state', () => {
    vi.stubEnv('ENCRYPTION_KEY', encryptionKey);
    const dto = publicInstanceDto({
      id: 6,
      username: 'app',
      password_encrypted: encryptData('secret', encryptionKey),
      health_status: 'error',
      health_score: 100,
    });

    expect(dto).toMatchObject({ hasCredential: true, health_status: 'error', health_score: 0 });
  });

  it('normalizes a lifecycle error to an error health status', () => {
    vi.stubEnv('ENCRYPTION_KEY', encryptionKey);
    const dto = publicInstanceDto({
      id: 12,
      username: 'app',
      password_encrypted: encryptData('secret', encryptionKey),
      status: 'error',
      health_status: 'healthy',
      health_score: 100,
    });

    expect(dto).toMatchObject({ health_status: 'error', health_score: 0 });
  });

  it('treats a legacy encrypted empty password as missing credentials', () => {
    vi.stubEnv('ENCRYPTION_KEY', encryptionKey);
    const dto = publicInstanceDto({
      id: 7,
      username: 'app',
      password_encrypted: legacyEncrypt(''),
      health_status: 'healthy',
      health_score: 100,
      status: 'active',
    });

    expect(dto).toMatchObject({ hasCredential: false, credentialVersion: 0, health_score: 0 });
  });

  it('treats a v2 encrypted empty password as missing credentials', () => {
    vi.stubEnv('ENCRYPTION_KEY', encryptionKey);
    const dto = publicInstanceDto({
      id: 8,
      username: 'app',
      password_encrypted: encryptData('', encryptionKey),
      health_status: 'healthy',
      health_score: 100,
      status: 'active',
    });

    expect(dto).toMatchObject({ hasCredential: false, credentialVersion: 0, health_score: 0 });
  });

  it('does not expose a stale healthy score when the username is blank', () => {
    const dto = publicInstanceDto({
      id: 9,
      username: '  ',
      password_encrypted: 'ciphertext',
      health_status: 'healthy',
      health_score: 100,
      status: 'active',
    });

    expect(dto).toMatchObject({ hasCredential: true, health_status: 'unknown', health_score: 0 });
  });

  it('does not treat an opaque ciphertext as usable health evidence', () => {
    const dto = publicInstanceDto({
      id: 10,
      username: 'app',
      password_encrypted: 'opaque-ciphertext',
      health_status: 'healthy',
      health_score: 100,
      status: 'active',
    });

    expect(dto).toMatchObject({ hasCredential: true, credentialVersion: 1, health_status: 'unknown', health_score: 0 });
  });

  it('normalizes stale healthy status when credentials are unavailable', () => {
    const dto = publicInstanceDto({
      id: 11,
      username: 'app',
      password_encrypted: 'opaque-ciphertext',
      health_status: 'healthy',
      health_score: 100,
      status: 'active',
    });

    expect(dto).toMatchObject({ hasCredential: true, health_status: 'unknown', health_score: 0 });
  });

  it('removes encrypted SSH credentials and distinguishes usable, unsaved, undecryptable, and rotation-required states', () => {
    vi.stubEnv('ENCRYPTION_KEY', encryptionKey);
    const otherKey = 'fedcba9876543210'.repeat(4);

    const opaque = publicServerDto({ id: 2, host: 'ssh.example.com', credential_encrypted: 'ciphertext', credential_value: 'must-not-leak' });
    expect(opaque).toMatchObject({ id: 2, hasCredential: true, credentialUsable: false, credentialVersion: 1 });
    expect(opaque).not.toHaveProperty('credential_encrypted');
    expect(opaque).not.toHaveProperty('credential_value');
    expect(JSON.stringify(opaque)).not.toContain('must-not-leak');

    const syntheticPass = ['synthetic', 'ssh', 'val'].join('-');
    const usablePassword = publicServerDto({
      id: 21,
      host: 'ssh-pwd.example.com',
      credential_type: 'password',
      credential_encrypted: encryptData(JSON.stringify({ username: 'ops', password: syntheticPass }), encryptionKey),
    });
    expect(usablePassword).toMatchObject({ id: 21, hasCredential: true, credentialUsable: true, credentialVersion: 1 });
    expect(JSON.stringify(usablePassword)).not.toContain(syntheticPass);

    const syntheticKey = ['synthetic', 'pem', 'material'].join('-');
    const usableKey = publicServerDto({
      id: 22,
      host: 'ssh-key.example.com',
      credential_type: 'key',
      credential_encrypted: encryptData(JSON.stringify({ username: 'ops', privateKey: syntheticKey }), encryptionKey),
    });
    expect(usableKey).toMatchObject({ id: 22, hasCredential: true, credentialUsable: true, credentialVersion: 1 });
    expect(JSON.stringify(usableKey)).not.toContain(syntheticKey);

    const unsaved = publicServerDto({ id: 23, host: 'ssh-empty.example.com', credential_type: 'password', credential_encrypted: '' });
    expect(unsaved).toMatchObject({ id: 23, hasCredential: false, credentialUsable: false, credentialVersion: 0 });

    const undecryptable = publicServerDto({
      id: 24,
      host: 'ssh-corrupt.example.com',
      credential_type: 'password',
      credential_encrypted: encryptData(JSON.stringify({ username: 'ops', password: syntheticPass }), otherKey),
    });
    expect(undecryptable).toMatchObject({ id: 24, hasCredential: true, credentialUsable: false, credentialVersion: 1 });

    const rotationTop = publicServerDto({
      id: 25,
      host: 'ssh-rot-1.example.com',
      credential_type: 'password',
      credential_encrypted: encryptData(LOST_KEY_ROTATION_SENTINEL, encryptionKey),
    });
    expect(rotationTop).toMatchObject({ id: 25, hasCredential: true, credentialUsable: false, credentialVersion: 1 });

    const rotationField = publicServerDto({
      id: 26,
      host: 'ssh-rot-2.example.com',
      credential_type: 'key',
      credential_encrypted: encryptData(JSON.stringify({ username: 'ops', privateKey: LOST_KEY_ROTATION_SENTINEL }), encryptionKey),
    });
    expect(rotationField).toMatchObject({ id: 26, hasCredential: true, credentialUsable: false, credentialVersion: 1 });

    const typeMismatch = publicServerDto({
      id: 27,
      host: 'ssh-mismatch.example.com',
      credential_type: 'key',
      credential_encrypted: encryptData(JSON.stringify({ username: 'ops', password: syntheticPass }), encryptionKey),
    });
    expect(typeMismatch).toMatchObject({ id: 27, hasCredential: true, credentialUsable: false, credentialVersion: 1 });
  });

  it('removes network device credential material while preserving presence flags', () => {
    const dto = publicNetworkDeviceDto({
      id: 3, host: '192.0.2.10', credential_encrypted: 'ssh-cipher',
      auth_secret_encrypted: 'auth-cipher', privacy_secret_encrypted: 'priv-cipher',
      has_snmp_credential: 1, has_ssh_credential: 1,
    });
    expect(dto).toMatchObject({ hasSnmpCredential: true, hasSshCredential: true, collection_enabled: false });
    expect(JSON.stringify(dto)).not.toContain('cipher');
  });

  it('uses an allowlist so joined/camelCase secret fields and backup content cannot leak', () => {
    const dto = publicNetworkDeviceDto({
      id: 4, name: 'edge-2', host: '192.0.2.11', collectionEnabled: true,
      credentialEncrypted: 'ssh-cipher', authSecret: 'snmp-auth', privacySecret: 'snmp-privacy',
      privateKeyEncrypted: 'key-cipher', contentEncrypted: 'backup-cipher', content: 'raw-config',
      arbitraryInternalValue: 'must-not-cross-boundary', hasSnmpCredential: true,
    });
    expect(dto).toMatchObject({ id: 4, name: 'edge-2', collection_enabled: true, hasSnmpCredential: true });
    expect(Object.keys(dto)).not.toContain('credentialEncrypted');
    expect(Object.keys(dto)).not.toContain('content');
    expect(JSON.stringify(dto)).not.toMatch(/cipher|snmp-auth|snmp-privacy|raw-config|must-not-cross-boundary/);
  });

  it('redacts notification credentials and webhook paths', () => {
    const dto = publicNotificationDto({ id: 3, config: {
      webhook_url: 'https://hooks.example.com/private-token',
      secret: 'secret-value',
      secret_encrypted: 'encrypted-webhook-secret',
      password_encrypted: 'encrypted-smtp-password',
    } });
    expect(dto).toMatchObject({ config: { endpoint: 'https://hooks.example.com', hasCredential: true } });
    expect(JSON.stringify(dto)).not.toContain('secret-value');
    expect(JSON.stringify(dto)).not.toContain('encrypted-webhook-secret');
    expect(JSON.stringify(dto)).not.toContain('private-token');
    expect(JSON.stringify(dto)).not.toContain('encrypted-smtp-password');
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
    hertzbeat_monitor_id: 99,
    hertzbeat_app: 'mysql',
    hertzbeat_sync_status: 'synced',
    hertzbeat_owner_key: 'internal-owner-uuid-must-not-leak',
    hertzbeat_collection_interval: 60,
    hertzbeat_monitor_host: 'host.docker.internal',
    hertzbeat_monitor_port: 3306,
    hertzbeat_bound_at_ms: 1700000000000,
    hertzbeat_last_error: null,
  };
  const inst = publicInstanceDto({ id: 1, name: 'orders', ...rawCols });
  const srv = publicServerDto({ id: 2, host: '192.0.2.2', port: 22, ...rawCols, hertzbeat_owner_key: null });
  const net = publicNetworkDeviceDto({ id: 3, name: 'sw1', host: '192.0.2.3', ...rawCols });

  for (const dto of [inst, srv, net]) {
    for (const key of Object.keys(rawCols)) {
      expect(dto).not.toHaveProperty(key);
    }
    expect(JSON.stringify(dto)).not.toContain('internal-owner-uuid-must-not-leak');
  }
  expect((inst as Record<string, unknown>).hertzbeat).toMatchObject({
    monitorId: 99, app: 'mysql', syncStatus: 'synced', ownership: 'managed',
    collectionInterval: 60, monitorHost: 'host.docker.internal', monitorPort: 3306, lastError: null,
  });
  expect((srv as Record<string, unknown>).hertzbeat).toMatchObject({ ownership: 'adopted' });
});
