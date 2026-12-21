import { describe, expect, it } from 'vitest';
import { loadPlatformTools } from '../adapter/get-agent-engine.js';
import { toolCatalog } from './catalog.js';
import { getToolSecurityDefinition, isActorFacingTool } from './security-catalog.js';
import { updateDbConfigTool } from './generated/slide-self-mgmt/update_db_config.js';

/**
 * Minimal explicit allowlist for verified non-secret metadata fields across
 * the platform tool catalog. Every other credential-like name fails closed.
 */
const ALLOWED_NON_SECRET_METADATA_FIELDS = new Set([
  'credential_ref',
  'snmp_port',
  'ssh_port',
]);

// Short 3-letter tokens stay exact-token matched to avoid false positives;
// unambiguous roots match as substrings so concatenated lowercase forms like
// `authsecret`, `dbpassword`, `privpassphrase`, `snmpcommunity`, `sshkey`
// fail closed.
const FORBIDDEN_SHORT_CREDENTIAL_TOKENS = new Set(['pwd', 'jwt', 'pem', 'dsn']);

const FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN =
  /(?:password|passwd|secret|token|passphrase|credential|community|authorization|cookie|snmp|ssh|private_?key|api_?key|access_?key|secret_?key|auth_?key|subscription_?key|connection_?(?:string|str|uri|url)|jdbc_?url)/;

function normalizeFieldTokens(rawKey: string): { underscore: string; tokens: string[] } {
  const splitCamel = rawKey
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  const tokens = splitCamel.split(/[^a-z0-9]+/).filter(Boolean);
  return { underscore: tokens.join('_'), tokens };
}

function isForbiddenCredentialFieldName(rawKey: string): boolean {
  const { underscore, tokens } = normalizeFieldTokens(rawKey);
  if (!underscore || ALLOWED_NON_SECRET_METADATA_FIELDS.has(underscore)) return false;
  if (tokens.some((token) => FORBIDDEN_SHORT_CREDENTIAL_TOKENS.has(token))) return true;
  return FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN.test(underscore);
}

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

function findPlaintextCredentialSchemaViolations(toolName: string, schema: unknown): string[] {
  const violations: string[] = [];
  for (const { path, key } of collectSchemaPropertyNames(schema)) {
    if (isForbiddenCredentialFieldName(key)) {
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
      'apiKey', 'api_key', 'x-api-key', 'accessKey', 'access_key', 'secretKey', 'secret_key',
      'clientSecret', 'client_secret', 'subscription-key', 'accessToken', 'access_token', 'accesstoken', 'authToken',
      'bearerToken', 'refresh_token', 'jwt', 'private-key', 'private_key_pem', 'privateKeyPem',
      'sshPrivateKey', 'ssh_private_key', 'sshkey', 'auth_passphrase', 'authpassphrase', 'priv_passphrase', 'privpassphrase', 'privacy_passphrase',
      'snmpCommunity', 'snmp_community', 'snmpcommunity', 'connectionString', 'connection-string', 'connectionUrl',
      'connection_url', 'dsn', 'jdbc_url', 'credentialValue', 'credential-value', 'credentialvalue', 'credentials',
      'auth-secret', 'authsecret', 'privacy-secret', 'privacysecret', 'authorization', 'cookie', 'snmpv3', 'ssh',
    ];
    for (const field of adversarialNames) {
      expect(isForbiddenCredentialFieldName(field), `should reject ${field}`).toBe(true);
    }

    for (const safeField of ['credential_ref', 'credentialRef', 'snmp_port', 'ssh_port', 'instance_id', 'host', 'port', 'username', 'database_name']) {
      expect(isForbiddenCredentialFieldName(safeField), `should allow ${safeField}`).toBe(false);
    }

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

    const violations = allTools.flatMap((tool) => findPlaintextCredentialSchemaViolations(tool.name, tool.parameters));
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
