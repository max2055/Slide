import { createHash, timingSafeEqual } from 'node:crypto';

const PREFIX = 'SHA256:';

export function normalizeSshHostKeyFingerprint(value: unknown): string {
  if (typeof value !== 'string') throw new Error('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
  const trimmed = value.trim();
  if (!trimmed.startsWith(PREFIX)) throw new Error('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
  const encoded = trimmed.slice(PREFIX.length).replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]{43}$/.test(encoded)) throw new Error('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.length !== 32) throw new Error('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
  return `${PREFIX}${encoded}`;
}

export function normalizeOptionalSshHostKeyFingerprint(value: unknown): string | undefined {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return undefined;
  return normalizeSshHostKeyFingerprint(value);
}

export function fingerprintSshHostKey(key: Buffer): string {
  return `${PREFIX}${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export function createSshHostVerifier(expectedFingerprint: unknown) {
  const expected = Buffer.from(normalizeSshHostKeyFingerprint(expectedFingerprint));
  return (key: Buffer, callback?: (verified: boolean) => void): boolean | void => {
    const received = Buffer.from(fingerprintSshHostKey(key));
    const verified = received.length === expected.length && timingSafeEqual(received, expected);
    if (callback) {
      callback(verified);
      return;
    }
    return verified;
  };
}

export function createOptionalSshHostVerifier(expectedFingerprint: unknown) {
  const normalized = normalizeOptionalSshHostKeyFingerprint(expectedFingerprint);
  return normalized ? createSshHostVerifier(normalized) : undefined;
}

/** Resolves the effective SSH host-key trust mode for `credentialType === 'key'` when callers omit `mode`. */
export function effectiveKeySshTrustMode(mode: unknown, expectedFingerprint: unknown): 'pinned' | 'insecure' | 'pending' | undefined {
  if (mode === 'pinned' || mode === 'insecure' || mode === 'pending') return mode;
  if (mode != null) return undefined;
  const hasFingerprint = typeof expectedFingerprint === 'string' && expectedFingerprint.trim().length > 0;
  return hasFingerprint ? 'pinned' : 'insecure';
}

/** Host identity and login authentication are independent.
 * Both password and private-key logins skip host-key verification by default when
 * no fingerprint is supplied (intranet ops fluency), while strictly enforcing any
 * supplied fingerprint, explicit `pinned`, or explicit `pending` block. */
export function createCredentialSshHostVerifier(credentialType: string, expectedFingerprint: unknown, mode?: unknown) {
  if (credentialType === 'password') return createOptionalSshHostVerifier(expectedFingerprint);
  if (credentialType !== 'key') throw new Error('SSH_CREDENTIAL_TYPE_INVALID');
  if (mode != null && mode !== 'pinned' && mode !== 'insecure' && mode !== 'pending') {
    throw new Error('SSH_TRUST_MODE_INVALID');
  }
  if (mode === 'pending') {
    throw new Error('SSH_TRUST_CONFIRMATION_REQUIRED');
  }
  if (mode === 'pinned') {
    return createSshHostVerifier(expectedFingerprint);
  }
  // Even explicit 'insecure' or omitted mode must validate and enforce a supplied fingerprint.
  return createOptionalSshHostVerifier(expectedFingerprint);
}
