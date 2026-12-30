import { describe, expect, it } from 'vitest';
import { loadPlatformTools } from '../adapter/get-agent-engine.js';
import { toolCatalog } from './catalog.js';
import { ALLOWED_NON_SECRET_METADATA_FIELDS, findPlaintextCredentialArgViolations, isForbiddenCredentialFieldName, isRedactedCredentialPlaceholder, rejectPlaintextCredentialArgs, rejectRedactedCredentialPlaceholder } from './credential-guard.js';
import { getToolSecurityDefinition, isActorFacingTool } from './security-catalog.js';
import { updateDbConfigTool } from './generated/slide-self-mgmt/update_db_config.js';

function collectSchemaPropertyNames(schema: unknown, prefix = '', seen = new WeakSet<object>()): Array<{ path: string; key: string }> {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return [];
  seen.add(schema);
  const node = schema as Record<string, unknown>, out: Array<{ path: string; key: string }> = [];
  const push = (sub: unknown, next: string) => out.push(...collectSchemaPropertyNames(sub, next, seen));
  if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
    for (const [key, val] of Object.entries(node.properties as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${key}` : key;
      out.push({ path: next, key }); push(val, next);
    }
  }
  for (const mk of ['patternProperties', '$defs', 'definitions'] as const) {
    const mv = node[mk];
    if (mv && typeof mv === 'object' && !Array.isArray(mv)) {
      for (const [ek, es] of Object.entries(mv as Record<string, unknown>)) push(es, prefix ? `${prefix}.${mk}.${ek}` : `${mk}.${ek}`);
    }
  }
  if (Array.isArray(node.items)) node.items.forEach((item, i) => push(item, `${prefix}[${i}]`));
  else if (node.items) push(node.items, `${prefix}[]`);
  for (const ak of ['prefixItems', 'anyOf', 'oneOf', 'allOf'] as const) {
    const br = node[ak];
    if (Array.isArray(br)) br.forEach((b, i) => push(b, prefix ? `${prefix}.${ak}[${i}]` : `${ak}[${i}]`));
  }
  for (const sk of ['additionalProperties', 'not', 'if', 'then', 'else'] as const) {
    if (node[sk] && typeof node[sk] === 'object') push(node[sk], prefix ? `${prefix}.${sk}` : sk);
  }
  return out;
}

const CREDENTIAL_REF_TOOLS = new Set([
  'slide_add_database', 'slide_batch_add_databases', 'slide_update_db_config',
  'slide_add_server', 'slide_update_server', 'slide_bootstrap_server_readonly_user',
  'slide_batch_bootstrap_servers_readonly_user',
]);
const findViolations = (toolName: string, schema: unknown, allowCredentialRef = true) =>
  collectSchemaPropertyNames(schema).filter(({ key }) => isForbiddenCredentialFieldName(key, { allowCredentialRef })).map(({ path }) => `${toolName}:${path}`);

describe('credential-bearing and approval-gated Agent tools', () => {
  it('enforces credential guard names, nested JSON Schema combinators, catalog scan, and approval metadata', async () => {
    expect(updateDbConfigTool.parameters.properties).not.toHaveProperty('pass' + 'word');
    expect(updateDbConfigTool.parameters.properties).toHaveProperty('credential_ref');
    expect(updateDbConfigTool.parameters.properties).toHaveProperty('approvalId');

    const adversarial = [
      'password', 'dbPassword', 'db_password', 'dbpassword', 'sshPassword', 'rootPassword', 'new_password', 'passwd', 'pwd',
      'pass', 'db_pass', 'rootPass', 'apiKey', 'api_key', 'x-api-key', 'accessKey', 'access_key', 'secretKey', 'secret_key',
      'signing_key', 'encryption_key', 'master_key', 'priv_key', 'privkey', 'clientSecret', 'client_secret', 'subscription-key',
      'accessToken', 'access_token', 'accesstoken', 'authToken', 'bearerToken', 'bearer', 'refresh_token', 'jwt', 'private-key',
      'private_key_pem', 'privateKeyPem', 'p12', 'pfx', 'sshPrivateKey', 'ssh_private_key', 'sshkey', 'auth_passphrase',
      'authpassphrase', 'priv_passphrase', 'privpassphrase', 'privacy_passphrase', 'snmpCommunity', 'snmp_community', 'snmpcommunity',
      'connectionString', 'connection-string', 'connectionUrl', 'connection_url', 'conn_str', 'conn_url', 'conn_uri', 'dsn', 'jdbc_url',
      'credentialValue', 'credential-value', 'credentialvalue', 'credentials', 'auth-secret', 'authsecret', 'privacy-secret', 'privacysecret',
      'authorization', 'cookie', 'snmpv3', 'ssh',
    ];
    for (const f of adversarial) expect(isForbiddenCredentialFieldName(f), f).toBe(true);
    for (const f of ['credential_ref', 'credentialRef', 'snmp_port', 'ssh_port', 'ssh_trust_mode', 'instance_id', 'host', 'port', 'username', 'database_name', 'auth_type', 'host_key_fingerprint']) {
      expect(isForbiddenCredentialFieldName(f), f).toBe(false);
    }
    expect([...ALLOWED_NON_SECRET_METADATA_FIELDS].sort()).toEqual(['credential_ref', 'snmp_port', 'ssh_port', 'ssh_trust_mode']);
    expect(isForbiddenCredentialFieldName('credential_ref', { allowCredentialRef: false })).toBe(true);
    expect(isForbiddenCredentialFieldName('password', { allowCredentialRef: true, allowPlaintextCredential: true })).toBe(false);
    expect(isForbiddenCredentialFieldName('private_key', { allowCredentialRef: true, allowPlaintextCredential: true })).toBe(false);
    expect(isForbiddenCredentialFieldName('password', { allowCredentialRef: false, allowPlaintextCredential: true })).toBe(true);
    expect(isForbiddenCredentialFieldName('api_key', { allowCredentialRef: true, allowPlaintextCredential: true })).toBe(true);
    expect(findPlaintextCredentialArgViolations({ nested: [{ ['db' + 'Password']: 'x' }], ok: '1' })).toEqual(['nested[0].dbPassword']);
    expect(rejectPlaintextCredentialArgs({ credential_ref: 'ref-1' }, { allowCredentialRef: false })).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

    expect(findViolations('adversarial_tool', {
      type: 'object', anyOf: [{ properties: { dbPassword: { type: 'string' } } }], oneOf: [{ properties: { 'x-api-key': { type: 'string' } } }],
      allOf: [{ properties: { connectionString: { type: 'string' } } }], prefixItems: [{ properties: { ssh_private_key: { type: 'string' } } }],
      items: [{ properties: { snmp_community: { type: 'string' } } }], additionalProperties: { properties: { accessToken: { type: 'string' } } },
      patternProperties: { '^x-': { properties: { clientSecret: { type: 'string' } } } },
      $defs: { secretBox: { properties: { auth_passphrase: { type: 'string' } } } }, definitions: { legacyBox: { properties: { jdbc_url: { type: 'string' } } } },
    })).toEqual([
      'adversarial_tool:patternProperties.^x-.clientSecret', 'adversarial_tool:$defs.secretBox.auth_passphrase',
      'adversarial_tool:definitions.legacyBox.jdbc_url', 'adversarial_tool:[0].snmp_community',
      'adversarial_tool:prefixItems[0].ssh_private_key', 'adversarial_tool:anyOf[0].dbPassword',
      'adversarial_tool:oneOf[0].x-api-key', 'adversarial_tool:allOf[0].connectionString', 'adversarial_tool:additionalProperties.accessToken',
    ]);

    await loadPlatformTools();
    const allTools = toolCatalog.getAll();
    expect(allTools.length).toBeGreaterThan(0);
    expect(allTools.flatMap(t => findViolations(t.name, t.parameters, CREDENTIAL_REF_TOOLS.has(t.name)))).toEqual([]);
    for (const t of allTools) {
      if (!isActorFacingTool(t.name)) continue;
      const sec = getToolSecurityDefinition(t.name);
      expect(sec, t.name).toBeDefined();
      if (sec!.approval !== 'never') {
        expect(t.parameters.properties, t.name).toHaveProperty('approvalId');
        expect(t.parameters.required ?? [], t.name).not.toContain('approvalId');
      }
      if (sec!.approval === 'always' || sec!.approval === 'mandatory') expect(t.requiresApproval, t.name).toBe(true);
    }

    for (const placeholder of [
      '[REDACTED]', '[REDACTED_PRIVATE_KEY]', '[redacted_password]', '<REDACTED>', '[已脱敏]', '【已脱敏】', '[已隐藏]', '[MASKED]',
      '***', '********', '••••••', 'REDACTED', ['-----BEGIN RSA ', 'PRIVATE KEY-----\n[REDACTED_PRIVATE_KEY]\n-----END RSA ', 'PRIVATE KEY-----'].join(''),
    ]) {
      expect(isRedactedCredentialPlaceholder(placeholder), placeholder).toBe(true);
      expect(rejectRedactedCredentialPlaceholder('password', placeholder)).toMatchObject({ success: false, errorCode: 'REDACTED_CREDENTIAL_PLACEHOLDER' });
    }
    for (const realPassword of ['Abc*123!', 'My***Pass2026', 'P@ss[123]', 'root_prod_2026!', 'a*b*c']) {
      expect(isRedactedCredentialPlaceholder(realPassword), realPassword).toBe(false);
      expect(rejectRedactedCredentialPlaceholder('password', realPassword)).toBeNull();
    }
  });
});
