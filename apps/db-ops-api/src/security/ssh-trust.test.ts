import { describe, expect, it } from 'vitest';
import { createCredentialSshHostVerifier, effectiveKeySshTrustMode, fingerprintSshHostKey } from './ssh-host-key.js';

describe('MAX-308 credential-scoped host trust (intranet default insecure when unpinned)', () => {
  const key = Buffer.from('host');
  it.each([undefined, null, '', '   '])('defaults key authentication to skip host-key verification when fingerprint and mode are omitted (%j)', value => {
    expect(createCredentialSshHostVerifier('key', value)).toBeUndefined();
    expect(createCredentialSshHostVerifier('key', value, 'insecure')).toBeUndefined();
  });
  it.each([undefined, null, '', '   '])('retains password optional semantics %j', value => {
    expect(createCredentialSshHostVerifier('password', value)).toBeUndefined();
  });
  it.each(['key', 'password'])('retains pin matching for %s', type => {
    const verifier = createCredentialSshHostVerifier(type, fingerprintSshHostKey(key));
    expect(verifier!(key)).toBe(true);
    expect(verifier!(Buffer.from('other'))).toBe(false);
  });
  it('enforces explicit pending/pinned modes, rejects invalid modes/pins, and never ignores a supplied pin', () => {
    expect(() => createCredentialSshHostVerifier('key', undefined, 'unknown')).toThrow('SSH_TRUST_MODE_INVALID');
    expect(() => createCredentialSshHostVerifier('key', undefined, 'pending')).toThrow('SSH_TRUST_CONFIRMATION_REQUIRED');
    expect(() => createCredentialSshHostVerifier('key', fingerprintSshHostKey(key), 'pending')).toThrow('SSH_TRUST_CONFIRMATION_REQUIRED');
    expect(() => createCredentialSshHostVerifier('key', undefined, 'pinned')).toThrow('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
    expect(() => createCredentialSshHostVerifier('key', '   ', 'pinned')).toThrow('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
    expect(() => createCredentialSshHostVerifier('key', 'bad', undefined)).toThrow('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
    expect(() => createCredentialSshHostVerifier('key', 'bad', 'insecure')).toThrow('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
    expect(createCredentialSshHostVerifier('key', fingerprintSshHostKey(key), 'insecure')!(Buffer.from('other'))).toBe(false);
    expect(effectiveKeySshTrustMode(undefined, undefined)).toBe('insecure');
    expect(effectiveKeySshTrustMode(undefined, '   ')).toBe('insecure');
    expect(effectiveKeySshTrustMode(undefined, fingerprintSshHostKey(key))).toBe('pinned');
    expect(effectiveKeySshTrustMode('pending', undefined)).toBe('pending');
    expect(effectiveKeySshTrustMode('pinned', undefined)).toBe('pinned');
  });
});
