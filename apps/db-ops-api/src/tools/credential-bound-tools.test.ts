import { describe, expect, it } from 'vitest';
import { loadPlatformTools } from '../adapter/get-agent-engine.js';
import { toolCatalog } from './catalog.js';
import {
  ALLOWED_NON_SECRET_METADATA_FIELDS,
  findPlaintextCredentialArgViolations,
  isForbiddenCredentialFieldName,
  rejectPlaintextCredentialArgs,
} from './credential-guard.js';
import { getToolSecurityDefinition, isActorFacingTool } from './security-catalog.js';
import { updateDbConfigTool } from './generated/slide-self-mgmt/update_db_config.js';

function collectSchemaPropertyNames(
  schema: unknown,
  prefix = '',
  seen = new WeakSet<object>(),
): Array<{ path: string; key: string }> {
  if (!schema || typeof schema !== 'object') return [];
  if (seen.has(schema)) return [];
  seen.add(schema);

  const node = schema as Record<string, unknown>;
  const collected: Array<{ path: string; key: string }> = [];

  if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
    for (const [key, value] of Object.entries(node.properties as Record<string, unknown>)) {
      const nextPath = prefix ? `${prefix}.${key}` : key;
      collected.push({ path: nextPath, key });
      collected.push(...collectSchemaPropertyNames(value, nextPath, seen));
    }
  }

  for (const mapKey of ['patternProperties', '$defs', 'definitions'] as const) {
    const mapValue = node[mapKey];
    if (mapValue && typeof mapValue === 'object' && !Array.isArray(mapValue)) {
      for (const [entryKey, entrySchema] of Object.entries(mapValue as Record<string, unknown>)) {
        const nextPath = prefix ? `${prefix}.${mapKey}.${entryKey}` : `${mapKey}.${entryKey}`;
        collected.push(...collectSchemaPropertyNames(entrySchema, nextPath, seen));
      }
    }
  }

  if (Array.isArray(node.items)) {
    node.items.forEach((item, index) => {
      collected.push(...collectSchemaPropertyNames(item, `${prefix}[${index}]`, seen));
    });
  } else if (node.items) {
    collected.push(...collectSchemaPropertyNames(node.items, `${prefix}[]`, seen));
  }

  for (const arrayKey of ['prefixItems', 'anyOf', 'oneOf', 'allOf'] as const) {
    const branches = node[arrayKey];
    if (Array.isArray(branches)) {
      branches.forEach((branch, index) => {
        const nextPath = prefix ? `${prefix}.${arrayKey}[${index}]` : `${arrayKey}[${index}]`;
        collected.push(...collectSchemaPropertyNames(branch, nextPath, seen));
      });
    }
  }

  for (const subKey of ['additionalProperties', 'not', 'if', 'then', 'else'] as const) {
    const subSchema = node[subKey];
    if (subSchema && typeof subSchema === 'object') {
      const nextPath = prefix ? `${prefix}.${subKey}` : subKey;
      collected.push(...collectSchemaPropertyNames(subSchema, nextPath, seen));
    }
  }

  return collected;
}

const CREDENTIAL_REF_TOOLS = new Set([
  'slide_add_database',
  'slide_update_db_config',
  'slide_add_server',
  'slide_update_server',
]);

function findPlaintextCredentialSchemaViolations(
  toolName: string,
  schema: unknown,
  allowCredentialRef = true,
): string[] {
  const violations: string[] = [];
  for (const { path, key } of collectSchemaPropertyNames(schema)) {
    if (isForbiddenCredentialFieldName(key, { allowCredentialRef })) {
      violations.push(`${toolName}:${path}`);
    }
  }
  return violations;
}

describe('credential-bearing and approval-gated Agent tools', () => {
  it('slide_update_db_config never exposes a plaintext password parameter to the model', () => {
    expect(updateDbConfigTool.parameters.properties).not.toHaveProperty('password');
    expect(updateDbConfigTool.parameters.properties).toHaveProperty('credential_ref');
    expect(updateDbConfigTool.parameters.properties).toHaveProperty('approvalId');
  });

  it('rejects adversarial credential parameter naming variants and nested JSON Schema combinators', () => {
    const adversarialNames = [
      'password', 'dbPassword', 'db_password', 'dbpassword', 'sshPassword', 'rootPassword', 'new_password', 'passwd', 'pwd',
      'pass', 'db_pass', 'rootPass',
      'apiKey', 'api_key', 'x-api-key', 'accessKey', 'access_key', 'secretKey', 'secret_key',
      'signing_key', 'encryption_key', 'master_key', 'priv_key', 'privkey',
      'clientSecret', 'client_secret', 'subscription-key', 'accessToken', 'access_token', 'accesstoken', 'authToken',
      'bearerToken', 'bearer', 'refresh_token', 'jwt', 'private-key', 'private_key_pem', 'privateKeyPem', 'p12', 'pfx',
      'sshPrivateKey', 'ssh_private_key', 'sshkey', 'auth_passphrase', 'authpassphrase', 'priv_passphrase', 'privpassphrase', 'privacy_passphrase',
      'snmpCommunity', 'snmp_community', 'snmpcommunity', 'connectionString', 'connection-string', 'connectionUrl',
      'connection_url', 'conn_str', 'conn_url', 'conn_uri', 'dsn', 'jdbc_url', 'credentialValue', 'credential-value', 'credentialvalue', 'credentials',
      'auth-secret', 'authsecret', 'privacy-secret', 'privacysecret', 'authorization', 'cookie', 'snmpv3', 'ssh',
    ];
    for (const field of adversarialNames) {
      expect(isForbiddenCredentialFieldName(field), `should reject ${field}`).toBe(true);
    }

    for (const safeField of ['credential_ref', 'credentialRef', 'snmp_port', 'ssh_port', 'ssh_trust_mode', 'instance_id', 'host', 'port', 'username', 'database_name', 'auth_type', 'host_key_fingerprint']) {
      expect(isForbiddenCredentialFieldName(safeField), `should allow ${safeField}`).toBe(false);
    }
    expect([...ALLOWED_NON_SECRET_METADATA_FIELDS].sort()).toEqual([
      'credential_ref',
      'snmp_port',
      'ssh_port',
      'ssh_trust_mode',
    ]);
    // Tools that do not consume credential_ref must reject it when allowCredentialRef=false.
    expect(isForbiddenCredentialFieldName('credential_ref', { allowCredentialRef: false })).toBe(true);
    expect(findPlaintextCredentialArgViolations({ nested: [{ dbPassword: 'x' }], ok: '1' })).toEqual(['nested[0].dbPassword']);
    const denied = rejectPlaintextCredentialArgs({ credential_ref: 'ref-1' }, { allowCredentialRef: false });
    expect(denied).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

    const nestedCombinatorSchema = {
      type: 'object',
      anyOf: [{ properties: { dbPassword: { type: 'string' } } }],
      oneOf: [{ properties: { 'x-api-key': { type: 'string' } } }],
      allOf: [{ properties: { connectionString: { type: 'string' } } }],
      prefixItems: [{ properties: { ssh_private_key: { type: 'string' } } }],
      items: [{ properties: { snmp_community: { type: 'string' } } }],
      additionalProperties: { properties: { accessToken: { type: 'string' } } },
      patternProperties: { '^x-': { properties: { clientSecret: { type: 'string' } } } },
      $defs: { secretBox: { properties: { auth_passphrase: { type: 'string' } } } },
      definitions: { legacyBox: { properties: { jdbc_url: { type: 'string' } } } },
    };
    const found = findPlaintextCredentialSchemaViolations('adversarial_tool', nestedCombinatorSchema);
    expect(found).toEqual([
      'adversarial_tool:patternProperties.^x-.clientSecret',
      'adversarial_tool:$defs.secretBox.auth_passphrase',
      'adversarial_tool:definitions.legacyBox.jdbc_url',
      'adversarial_tool:[0].snmp_community',
      'adversarial_tool:prefixItems[0].ssh_private_key',
      'adversarial_tool:anyOf[0].dbPassword',
      'adversarial_tool:oneOf[0].x-api-key',
      'adversarial_tool:allOf[0].connectionString',
      'adversarial_tool:additionalProperties.accessToken',
    ]);
  });

  it('never exposes plaintext credential parameter names across the entire platform tool catalog', async () => {
    await loadPlatformTools();
    const allTools = toolCatalog.getAll();
    expect(allTools.length).toBeGreaterThan(0);

    const violations = allTools.flatMap((tool) =>
      findPlaintextCredentialSchemaViolations(tool.name, tool.parameters, CREDENTIAL_REF_TOOLS.has(tool.name)),
    );
    expect(violations).toEqual([]);
  });

  it('keeps approval metadata and approvalId schema aligned for all actor-facing approval-gated tools', async () => {
    await loadPlatformTools();
    for (const tool of toolCatalog.getAll()) {
      if (!isActorFacingTool(tool.name)) continue;
      const security = getToolSecurityDefinition(tool.name);
      expect(security, tool.name).toBeDefined();
      if (security!.approval !== 'never') {
        expect(tool.parameters.properties, `${tool.name} should declare optional approvalId`).toHaveProperty('approvalId');
        expect(tool.parameters.required ?? [], `${tool.name} approvalId must be optional`).not.toContain('approvalId');
      }
      if (security!.approval === 'always' || security!.approval === 'mandatory') {
        expect(tool.requiresApproval, `${tool.name} should set requiresApproval=true`).toBe(true);
      }
    }
  });
});
