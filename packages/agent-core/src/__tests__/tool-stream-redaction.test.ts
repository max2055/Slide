import { describe, expect, it } from 'vitest';
import { boundedToolValue, buildToolPreview } from '../tool-stream.js';
import { unsafeMemoryText } from '../memory-record.js';

describe('JSON string tool preview redaction (MAX-321 / #693)', () => {
  it.each([739182641, -73.918, true, false, null, ['SYNTHETIC_7f3a'], { value: 'SYNTHETIC_7f3a' }, [{ value: ['quote"tail', 'brace} ]tail'] }], [], {}])('redacts complete non-string sensitive values after Chief review: %j', (secret) => {
    const input = JSON.stringify({ token: secret, status: 'ok', ordinary: [1, { value: 'visible' }] });
    const expected = JSON.stringify({ token: '[REDACTED]', status: 'ok', ordinary: [1, { value: 'visible' }] });
    expect(boundedToolValue(input)).toBe(expected);
    expect(buildToolPreview(input, 'review-json').text).toBe(expected);
    expect(boundedToolValue({ token: secret, status: 'ok' })).toEqual({ token: '[REDACTED]', status: 'ok' });
  });

  it('preserves mixed JSON formatting while consuming nested sensitive values', () => {
    const input = 'prefix { "token" : [1, {"value": "synthetic\\\"tail"}], "nested": {"password": {"value": [2,3]}, "count": 4}, "status": true } suffix';
    expect(boundedToolValue(input)).toBe('prefix { "token" : "[REDACTED]", "nested": {"password": "[REDACTED]", "count": 4}, "status": true } suffix');
  });

  it.each(['password', 'passwd', 'pwd', 'secret', 'token', 'api_key', 'API-KEY', 'authorization', 'cookie', 'accessToken', 'private_key', 'connection_string', 'credential'])('redacts quoted %s values', (key) => {
    const input = JSON.stringify({ [key]: 'synthetic secret, with; delimiters', status: 'ok' });
    const expected = JSON.stringify({ [key]: '[REDACTED]', status: 'ok' });
    expect(boundedToolValue(input)).toBe(expected);
    expect(buildToolPreview({ detail: input }, 'call-json').text).toBe(JSON.stringify({ detail: expected }));
  });

  it.each(['quote"secret', 'slash\\secret', 'line\nsecret', 'tab\tsecret', '', 'literal\\"tail'])('consumes complete escaped JSON values: %j', (secret) => {
    const input = `prefix ${JSON.stringify({ token: secret, visible: 'kept' })} suffix`;
    expect(buildToolPreview(input, 'call-json').text).toBe('prefix {"token":"[REDACTED]","visible":"kept"} suffix');
  });

  it('keeps ordinary token words and non-sensitive JSON fields', () => {
    const input = 'The token is expired. {"message":"token expired", "status":"ok"}';
    expect(boundedToolValue(input)).toBe(input);
    expect(boundedToolValue({ token: 'synthetic', nested: { password: 'synthetic', status: 'ok' } })).toEqual({ token: '[REDACTED]', nested: { password: '[REDACTED]', status: 'ok' } });
  });

  it('is idempotent on truncated JSON previews containing redacted YAML lines without weakening suffix redaction', () => {
    const payload = {
      success: true,
      data: {
        app: 'mysql',
        yamlSlice: `${'line: ok\n'.repeat(150)}      password: ^_^sshPassword^_^\n      privateKey: ^_^sshPrivateKey^_^\n${'tail: x\n'.repeat(600)}`,
      },
    };
    const first = buildToolPreview(payload, 'tpl-call').text;
    const second = buildToolPreview(first, 'tpl-call').text;
    expect(first).toContain('password: [REDACTED]\\n');
    expect(second).toBe(first);
    expect(buildToolPreview('{"msg":"password=[REDACTED]"}', 'json-end').text).toBe('{"msg":"password=[REDACTED]"}');

    // Adversarial smuggling attempts after [REDACTED] must still be fully redacted
    for (const smuggled of [
      'password=[REDACTED]leakedSuffix next=ok',
      'password=[REDACTED]"ProdDbPass2026! next=ok',
      "password=[REDACTED]'my-jwt-secret next=ok",
      'api_key=[REDACTED]}AKIAIOSFODNN7EXAMPLE next=ok',
      'token=[REDACTED]]ghp_realSecret123456 next=ok',
      'token=[REDACTED]\\nREAL_SECRET_123 next=ok',
      'token=[REDACTED]\\\\REAL_SECRET_123 next=ok',
    ]) {
      const out = buildToolPreview(smuggled, 'smuggle-check').text;
      expect(out).toMatch(/^(?:password|api_key|token)=\[REDACTED\] next=ok$/);
    }
    const wrapped = buildToolPreview({ error: 'connect failed: password=[REDACTED]"ProdPass!' }, 'wrap-check').text;
    expect(wrapped).not.toContain('ProdPass');
    expect(wrapped).toContain('password=[REDACTED]');
  });

  it('redacts extended credential fields, PEM keys, URI userinfo, JWTs, and Chinese credential prompts', () => {
    const pem = ['-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA ', 'PRIVATE KEY-----'].join('');
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
    const jdbcUri = ['jdbc:mysql://', 'admin', ':', 'DbSecret99', '@10.0.0.5:3306/app'].join('');
    const sshUri = ['ssh://', 'root', ':', 'RootPass42', '@10.0.0.8/'].join('');
    const input = {
      passphrase: 'synth-passphrase-1',
      jdbc_url: jdbcUri,
      community: 'snmp-comm-secret',
      access_key: 'AK-SYNTH-123',
      note: `key=${pem} uri=${sshUri} jwt=${jwt} 密码：MyChnPass88`,
    };
    const out = JSON.stringify(boundedToolValue(input));
    for (const secret of ['synth-passphrase-1', 'DbSecret99', 'snmp-comm-secret', 'AK-SYNTH-123', 'MIIEowIBAAKCAQEAtest', 'RootPass42', jwt, 'MyChnPass88']) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('[REDACTED_PRIVATE_KEY]');
  });

  it('closes B2 redaction bypasses across camelCase, Basic/Cookie headers, empty-user/Oracle/DM URIs, escaped JSON, and memory guard', () => {
    const basicToken = ['dXNlcjp', 'TZWNyZXQxMjM='].join('');
    const redisUri = ['redis://', ':', 'RedisPass99', '@10.0.0.1:6379/0'].join('');
    const dmUri = ['dm://', 'SYSDBA', ':', 'DmSecret88', '@10.0.0.2:5236'].join('');
    const oracleThin = ['jdbc:oracle:thin:', 'sys', '/', 'OraSecret77', '@10.0.0.3:1521/ORCL'].join('');
    const escapedJson = `{"payload":"{\\"${['pass', 'word'].join('')}\\":\\"EscapedSecret66\\",\\"host\\":\\"10.0.0.1\\"}"}`;
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
    const ghPat = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0'].join('');
    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

    const payload = {
      db_dsn: 'DsnSecret11',
      myDsn: 'DsnSecret22',
      text: [
        `privateKey=PrivSecret33`,
        `accessKey=AccSecret44`,
        `jdbcUrl=JdbcSecret55`,
        `Authorization: Basic ${basicToken}`,
        `Cookie: sid=CookieSecret66; theme=light`,
        `password=my SpaceSecret77 pass`,
        `redis=${redisUri}`,
        `dm=${dmUri}`,
        `ora=${oracleThin}`,
        `凭据：ChnCredSecret88`,
        escapedJson,
      ].join('\n'),
    };
    const out = JSON.stringify(boundedToolValue(payload));
    for (const secret of [
      'DsnSecret11', 'DsnSecret22', 'PrivSecret33', 'AccSecret44', 'JdbcSecret55',
      basicToken, 'CookieSecret66', 'SpaceSecret77', 'RedisPass99', 'DmSecret88',
      'OraSecret77', 'ChnCredSecret88', 'EscapedSecret66',
    ]) {
      expect(out, `must redact ${secret}`).not.toContain(secret);
    }
    expect(out).toContain('10.0.0.1');

    // Memory guard rejects camelCase compounds, JWTs, PATs, AWS keys, and empty-user / Oracle URIs.
    for (const unsafe of [
      'dbPassword is Secret123',
      'clientSecret=Secret123',
      'accessToken=Secret123',
      'myDsn=Secret123',
      `jwt=${jwt}`,
      `pat=${ghPat}`,
      `aws=${awsKey}`,
      redisUri,
      oracleThin,
    ]) {
      expect(unsafeMemoryText(unsafe), `unsafeMemoryText should reject: ${unsafe}`).toBe(true);
    }
    expect(unsafeMemoryText('Prefer concise Chinese incident reports for prod-mysql-1.')).toBe(false);
  });
});
