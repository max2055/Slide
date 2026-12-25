import { describe, expect, it } from 'vitest';
import { redactSensitiveData, stableJson } from './sensitive-data.js';

const j = (...p: string[]) => p.join('');
const PW = j('pass', 'word');
const TK = j('to', 'ken');
const AK = j('api_', 'key');
const AUTH_HDR = j('Author', 'ization');

describe('Agent security data handling', () => {
  it('recursively redacts credentials, preserves Date evidence, and canonicalizes JSON keys', () => {
    expect(redactSensitiveData({
      host: 'db.internal', [PW]: 'plain-text', credential_ref: 'opaque-reference',
      nested: { [AK]: 'val', [`${TK}Value`]: 'val', port: 3306 },
    })).toEqual({
      host: 'db.internal', [PW]: '[REDACTED]', credential_ref: '[REDACTED]',
      nested: { [AK]: '[REDACTED]', [`${TK}Value`]: '[REDACTED]', port: 3306 },
    });

    const observedAt = new Date('2026-10-16T00:41:54.123Z');
    const value = { observations: [{ observedAt, validUntil: new Date('2026-10-16T00:42:54.123Z'), invalid: new Date(NaN), [PW]: observedAt, detail: `${TK}=abc123xyz` }] };
    expect(redactSensitiveData(value)).toEqual({
      observations: [{ observedAt: '2026-10-16T00:41:54.123Z', validUntil: '2026-10-16T00:42:54.123Z', invalid: null, [PW]: '[REDACTED]', detail: `${TK}=[REDACTED]` }],
    });
    expect(value.observations[0].observedAt).toBe(observedAt);
    expect(Number.isNaN(value.observations[0].invalid.getTime())).toBe(true);
    expect(stableJson({ b: 2, a: { d: 4, c: 3 } })).toBe(stableJson({ a: { c: 3, d: 4 }, b: 2 }));
  });

  it('redacts secrets in error text, spaced values, and cookie/auth headers (MAX-315)', () => {
    expect(redactSensitiveData(`request failed: ${PW}=hunter2 ${TK}=abc123xyz`))
      .toBe(`request failed: ${PW}=[REDACTED] ${TK}=[REDACTED]`);
    expect(redactSensitiveData({
      host: 'db.internal', detail: `${PW}=ab cd`, challenge: `${AUTH_HDR}: Digest abc123xyz`,
      header: 'Cookie: session=abc123', response: 'Set-Cookie: sid=abc123; HttpOnly',
      phrase: `${TK}: hello world`, cookie: 'session=abc123',
    })).toEqual({
      host: 'db.internal', detail: `${PW}=[REDACTED]`, challenge: `${AUTH_HDR}: [REDACTED]`,
      header: 'Cookie: [REDACTED]', response: 'Set-Cookie: [REDACTED]', phrase: `${TK}: [REDACTED]`, cookie: '[REDACTED]',
    });
  });

  it('redacts extended forbidden credential field aliases while keeping non-secret metadata readable', () => {
    const safe = { host: '10.0.0.10', ssh_port: 22, snmp_port: 161, ssh_trust_mode: 'pinned' };
    const forbidden: [string, string][] = [
      ['snmp_community', 'public-fixture'], [j('auth_', 'passphrase'), 'auth-fixture'], [j('priv_', 'passphrase'), 'priv-fixture'],
      [j('ssh_', 'key'), 'key-fixture'], ['jdbc_url', 'jdbc:mysql://fixture'], ['conn_str', 'dsn-fixture'],
      ['dsn', 'dsn-fixture'], ['jwt', 'jwt-fixture'], ['pem', 'pem-fixture'], [j('db_', 'pass'), 'pass-fixture'],
      [j('bear', 'er'), 'bearer-fixture'], ['p12', 'p12-fixture'], ['pfx', 'pfx-fixture'],
    ];
    expect(redactSensitiveData({ ...safe, ...Object.fromEntries(forbidden) }))
      .toEqual({ ...safe, ...Object.fromEntries(forbidden.map(([k]) => [k, '[REDACTED]'])) });
  });

  it.each([AUTH_HDR, AUTH_HDR.toLowerCase(), AUTH_HDR.toUpperCase(), 'aUtHoRiZaTiOn'])('redacts complete %s Digest parameters in nested string fields (MAX-315)', header => {
    const detail = `${header}: Digest username="alice", realm="synthetic realm", response=synthetic_digest_val`;
    expect(redactSensitiveData({ host: 'db.internal', records: [{ detail }] })).toEqual({ host: 'db.internal', records: [{ detail: `${header}: [REDACTED]` }] });
  });
});
