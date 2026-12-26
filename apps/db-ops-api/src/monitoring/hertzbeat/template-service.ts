import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from 'yaml';
import { auditLogManager } from '../../audit/audit-log.js';
import type { ActorContext } from '../../auth/actor-context.js';
import { dbConnection } from '../../db-connection.js';
import { redactSensitiveText } from '../../security/log-redaction.js';
import { ALLOWED_HERTZBEAT_APP_SET, isDatabaseApp } from './app-profiles.js';
import type { HertzBeatMetricApp } from './bindings.js';
import { isSafeHertzBeatAppName, type HertzBeatClient } from './client.js';
import { parseAppDefineGroups } from './direct-reader.js';
import { InventoryActionError } from './inventory-service.js';
import { describeHertzBeatMetrics, findHertzBeatMetric } from './metric-catalog.js';
import { displayId } from './native-display-catalog.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime } from './runtime.js';

const MAX_TEMPLATE_YAML_BYTES = 512 * 1024;
const MAX_SNAPSHOT_JSON_BYTES = 64_000;
const MAX_PREVIEW_BYTES = 12_000;
const MAX_YAML_DEPTH = 24;
const MAX_YAML_NODES = 50_000;
const MAX_SNAPSHOTS_PER_APP = 10;
const SNAPSHOT_KEY_PREFIX = 'hertzbeat.tpl_snap.';
const SNAPSHOT_INDEX_KEY_PREFIX = 'hertzbeat.tpl_snap_idx.';
const AGENT_TOOL_CLIENT_IP = 'agent-tool';

const DB_REQUIRED_INTERNAL_GROUPS: Readonly<
  Record<'mysql' | 'postgresql' | 'oracle' | 'dm', ReadonlyArray<{ group: string; requiredFields: readonly string[] }>>
> = {
  mysql: [
    { group: 'database_size', requiredFields: ['size_bytes'] },
    { group: 'status', requiredFields: ['uptime'] },
    { group: 'session_snapshot', requiredFields: [] },
    { group: 'workload_rank', requiredFields: [] },
  ],
  postgresql: [
    { group: 'database_size', requiredFields: ['size_bytes'] },
    { group: 'instance_uptime', requiredFields: ['uptime_seconds'] },
    { group: 'session_snapshot', requiredFields: [] },
    { group: 'workload_rank', requiredFields: [] },
  ],
  oracle: [
    { group: 'tablespace', requiredFields: ['bytes', 'file_id', 'tablespace_name'] },
    { group: 'instance_uptime', requiredFields: ['uptime_seconds'] },
    { group: 'session_snapshot', requiredFields: [] },
    { group: 'workload_rank', requiredFields: [] },
  ],
  dm: [
    { group: 'database_size', requiredFields: ['size_bytes'] },
    { group: 'instance_uptime', requiredFields: ['uptime_seconds'] },
    { group: 'session_snapshot', requiredFields: [] },
    { group: 'workload_rank', requiredFields: [] },
  ],
};

const PLACEHOLDER_VALUE_RE = /^\^_\^[a-zA-Z0-9_.-]+\^_\^$/;
const EXTRA_SECRET_FIELD_KEYS = new Set([
  'password', 'privatekey', 'privatekeypassphrase', 'community', 'authpassphrase',
  'privpassphrase', 'token', 'secret', 'proxypassword', 'proxyprivatekey',
  'sshpassword', 'sshprivatekey', 'sshprivatekeypassphrase', 'authorization', 'apikey', 'accesstoken',
]);
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?:\s+BLOCK)?-----/i;
const URL_USERINFO_SECRET_RE = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@^]+:([^/\s@^]+)@/i;
const URL_QUERY_SECRET_RE = /[?&](?:password|passwd|pwd|token|secret|api_?key|access_?token)=([^&\s]+)/i;
const BEARER_OR_APIKEY_RE = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{12,})\b/;
const TARGET_ENDPOINT_KEYS = new Set(['host', 'proxyHost', 'sshHost', 'url']);

const NON_SECRET_TEMPLATE_KEYS = new Set([
  'authpasswordencryption', 'privpasswordencryption',
]);
const TEMPLATE_SECRET_KEY_RE = /(?:password|passwd|pwd|secret|token|passphrase|community|authorization|cookie|private_?key|priv_?key|api_?key|access_?key|secret_?key|auth_?key|credential)/i;

function isSecretTemplateField(key: string): boolean {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (NON_SECRET_TEMPLATE_KEYS.has(compact)) return false;
  if (EXTRA_SECRET_FIELD_KEYS.has(compact)) return true;
  return TEMPLATE_SECRET_KEY_RE.test(key);
}

/** Redact literal secrets in YAML lines while preserving legitimate `^_^placeholder^_^` tokens intact. */
function redactTemplateYamlLines(yamlText: string): string {
  return yamlText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const kv = /^(\s*-?\s*([A-Za-z0-9_.-]+)\s*:\s*)(.+)$/.exec(line);
      if (kv) {
        const [, prefix, key, rawVal] = kv;
        const val = rawVal.trim().replace(/^['"]|['"]$/g, '');
        if (PLACEHOLDER_VALUE_RE.test(val)) return line;
        if (isSecretTemplateField(key) && val && !val.startsWith('#')) return `${prefix}[REDACTED]`;
      }
      if (hasEmbeddedSecretInString(line)) return redactSensitiveText(line);
      return line;
    })
    .join('\n');
}

function scanProtocolTargetEndpoints(cfg: unknown, prefix: string, errors: string[], depth = 0): void {
  if (depth > MAX_YAML_DEPTH || !cfg || typeof cfg !== 'object') return;
  if (Array.isArray(cfg)) {
    cfg.forEach((item, idx) => scanProtocolTargetEndpoints(item, `${prefix}[${idx}]`, errors, depth + 1));
    return;
  }
  for (const [k, v] of Object.entries(cfg as Record<string, unknown>)) {
    const next = `${prefix}.${k}`;
    if (TARGET_ENDPOINT_KEYS.has(k) && !isPlaceholderOrEmptyString(v)) {
      errors.push(`TIER1_LITERAL_TARGET_ENDPOINT_DENIED:${next}`);
    } else if (v && typeof v === 'object') {
      scanProtocolTargetEndpoints(v, next, errors, depth + 1);
    }
  }
}

function isPlaceholderOrEmptyString(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return !trimmed || PLACEHOLDER_VALUE_RE.test(trimmed);
}

function hasEmbeddedSecretInString(str: string): boolean {
  if (PRIVATE_KEY_HEADER_RE.test(str) || BEARER_OR_APIKEY_RE.test(str)) return true;
  const userinfo = URL_USERINFO_SECRET_RE.exec(str);
  if (userinfo && !PLACEHOLDER_VALUE_RE.test(userinfo[1])) return true;
  const queryMatch = URL_QUERY_SECRET_RE.exec(str);
  if (queryMatch && !PLACEHOLDER_VALUE_RE.test(queryMatch[1])) return true;
  return false;
}

function inspectYamlAstSafety(rootNode: unknown): string | null {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: rootNode, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (!node || typeof node !== 'object') continue;
    visited += 1;
    if (depth > MAX_YAML_DEPTH) return 'TEMPLATE_YAML_DEPTH_EXCEEDED';
    if (visited > MAX_YAML_NODES) return 'TEMPLATE_YAML_NODE_LIMIT_EXCEEDED';
    if (isAlias(node)) return 'TEMPLATE_YAML_ALIAS_DENIED';
    const tagged = node as { tag?: unknown; anchor?: unknown };
    if (typeof tagged.tag === 'string' && tagged.tag.length > 0) return 'TEMPLATE_YAML_TAG_DENIED';
    if (typeof tagged.anchor === 'string' && tagged.anchor.length > 0) return 'TEMPLATE_YAML_ANCHOR_DENIED';
    if (isMap(node)) {
      for (const item of node.items) {
        if (isPair(item)) {
          if (isScalar(item.key) && String(item.key.value) === '<<') return 'TEMPLATE_YAML_MERGE_KEY_DENIED';
          stack.push({ node: item.key, depth: depth + 1 });
          stack.push({ node: item.value, depth: depth + 1 });
        }
      }
    } else if (isSeq(node)) {
      for (const item of node.items) stack.push({ node: item, depth: depth + 1 });
    }
  }
  return null;
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  return { text: buf.toString('utf8').replace(/\uFFFD+$/, ''), truncated: true };
}

export interface TemplateContractValidationResult {
  valid: boolean;
  app: string;
  yamlHash: string;
  errors: string[];
  warnings: string[];
  metricGroups: Array<{
    name: string;
    priority: number;
    visible: boolean;
    protocol: string;
    fieldCount: number;
  }>;
}

export interface TemplateSnapshotMeta {
  snapshotId: string;
  app: string;
  yamlHash: string;
  savedAt: string;
  savedBy: string;
  note: string | null;
}

interface StoredSnapshotPayload extends TemplateSnapshotMeta {
  encoding: 'gzip+base64';
  yamlGz: string;
}

export interface TemplateDiffSummary {
  changed: boolean;
  addedLines: number;
  removedLines: number;
  preview: string;
  truncated: boolean;
}

export interface HertzBeatTemplateServiceDeps {
  resolveRuntime?: () => Promise<ActiveHertzBeatRuntime | null>;
  inspectConfigState?: () => Promise<'enabled' | 'disabled' | 'unusable' | 'absent' | 'error'>;
  poolProvider?: () => Pool | null;
  logConfigChange?: typeof auditLogManager.logConfigChange;
  now?: () => number;
}

export interface TemplateYamlEdit {
  target: string;
  replacement: string;
}

const MAX_TEMPLATE_EDITS = 20;
const MAX_TEMPLATE_EDIT_CHARS = 32_768;

export function applyTemplateEdits(currentYaml: string, edits: readonly TemplateYamlEdit[]): string {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > MAX_TEMPLATE_EDITS) {
    throw new InventoryActionError(400, 'TEMPLATE_EDITS_INVALID');
  }
  let yaml = currentYaml.replace(/\r\n/g, '\n');
  for (let i = 0; i < edits.length; i++) {
    const item = edits[i];
    if (!item || typeof item.target !== 'string' || typeof item.replacement !== 'string') {
      throw new InventoryActionError(400, 'TEMPLATE_EDITS_INVALID', { editIndex: i });
    }
    if (item.target.length === 0 || item.target.length > MAX_TEMPLATE_EDIT_CHARS || item.replacement.length > MAX_TEMPLATE_EDIT_CHARS) {
      throw new InventoryActionError(400, 'TEMPLATE_EDITS_INVALID', { editIndex: i });
    }
    const target = item.target.replace(/\r\n/g, '\n');
    const replacement = item.replacement.replace(/\r\n/g, '\n');
    const firstIdx = yaml.indexOf(target);
    if (firstIdx < 0) {
      throw new InventoryActionError(400, 'TEMPLATE_EDIT_NOT_FOUND', { editIndex: i });
    }
    if (yaml.indexOf(target, firstIdx + 1) >= 0) {
      throw new InventoryActionError(400, 'TEMPLATE_EDIT_AMBIGUOUS', { editIndex: i });
    }
    yaml = `${yaml.slice(0, firstIdx)}${replacement}${yaml.slice(firstIdx + target.length)}`;
    if (Buffer.byteLength(yaml, 'utf8') > MAX_TEMPLATE_YAML_BYTES) {
      throw new InventoryActionError(400, 'TEMPLATE_YAML_TOO_LARGE', { editIndex: i });
    }
  }
  return yaml;
}

export function hashTemplateYaml(yamlText: string): string {
  return createHash('sha256').update(yamlText.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function scanObjectForLiteralSecrets(value: unknown, path = '', depth = 0, seen = new WeakSet<object>()): string[] {
  if (depth > MAX_YAML_DEPTH) return [`${path || 'root'}:DEPTH_EXCEEDED`];
  if (!value || typeof value !== 'object') return [];
  if (seen.has(value)) return [];
  seen.add(value);
  const violations: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      violations.push(...scanObjectForLiteralSecrets(item, `${path}[${i}]`, depth + 1, seen));
    });
    return violations;
  }
  const obj = value as Record<string, unknown>;
  if (path.startsWith('params')) {
    // Still inspect params[].defaultValue so hardcoded secrets cannot hide in param defaults.
    const fieldName = typeof obj.field === 'string' ? obj.field : '';
    const paramType = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
    if (Object.prototype.hasOwnProperty.call(obj, 'defaultValue')) {
      const defVal = obj.defaultValue;
      const isSecretParam = paramType === 'password' || (fieldName && isSecretTemplateField(fieldName));
      if (isSecretParam && !isPlaceholderOrEmptyString(defVal)) {
        violations.push(`${path}.defaultValue:LITERAL_SECRET`);
      } else if (typeof defVal === 'string' && hasEmbeddedSecretInString(defVal)) {
        violations.push(`${path}.defaultValue:EMBEDDED_SECRET`);
      }
    }
    return violations;
  }
  for (const [key, entry] of Object.entries(obj)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (isSecretTemplateField(key)) {
      if (!isPlaceholderOrEmptyString(entry)) {
        violations.push(`${nextPath}:LITERAL_SECRET`);
      }
      continue;
    }
    if (typeof entry === 'string') {
      if (hasEmbeddedSecretInString(entry)) {
        violations.push(`${nextPath}:LITERAL_SECRET`);
      }
    } else if (entry && typeof entry === 'object') {
      violations.push(...scanObjectForLiteralSecrets(entry, nextPath, depth + 1, seen));
    }
  }
  return violations;
}

/**
 * Deterministic contract validator protecting Slide core metric groups, fields,
 * availability definitions, and credential placeholders before any template write.
 */
export function validateHertzBeatTemplateContract(
  expectedApp: string,
  yamlText: string,
): TemplateContractValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const yamlHash = typeof yamlText === 'string' ? hashTemplateYaml(yamlText) : '';

  if (!isSafeHertzBeatAppName(expectedApp)) {
    return { valid: false, app: String(expectedApp), yamlHash, errors: ['INVALID_APP_NAME'], warnings, metricGroups: [] };
  }
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    return { valid: false, app: expectedApp, yamlHash, errors: ['TEMPLATE_YAML_EMPTY'], warnings, metricGroups: [] };
  }
  if (Buffer.byteLength(yamlText, 'utf8') > MAX_TEMPLATE_YAML_BYTES) {
    return { valid: false, app: expectedApp, yamlHash, errors: ['TEMPLATE_YAML_TOO_LARGE'], warnings, metricGroups: [] };
  }
  if (PRIVATE_KEY_HEADER_RE.test(yamlText)) {
    return { valid: false, app: expectedApp, yamlHash, errors: ['TEMPLATE_LITERAL_SECRET_DENIED'], warnings, metricGroups: [] };
  }

  let doc: unknown;
  try {
    const parsedDoc = parseDocument(yamlText, {
      strict: true,
      uniqueKeys: true,
      stringKeys: true,
      resolveKnownTags: false,
      merge: false,
      logLevel: 'silent',
    });
    if (parsedDoc.errors.length > 0 || parsedDoc.warnings.length > 0) {
      return { valid: false, app: expectedApp, yamlHash, errors: ['TEMPLATE_YAML_SYNTAX_ERROR'], warnings, metricGroups: [] };
    }
    const astError = inspectYamlAstSafety(parsedDoc.contents);
    if (astError) {
      return { valid: false, app: expectedApp, yamlHash, errors: [astError], warnings, metricGroups: [] };
    }
    doc = parsedDoc.toJS({ maxAliasCount: 0 });
  } catch {
    return { valid: false, app: expectedApp, yamlHash, errors: ['TEMPLATE_YAML_SYNTAX_ERROR'], warnings, metricGroups: [] };
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { valid: false, app: expectedApp, yamlHash, errors: ['TEMPLATE_ROOT_NOT_OBJECT'], warnings, metricGroups: [] };
  }
  const root = doc as Record<string, unknown>;
  if (root.app !== expectedApp) {
    errors.push(`TEMPLATE_APP_MISMATCH: expected ${expectedApp}, got ${String(root.app ?? '')}`);
  }
  if (typeof root.category !== 'string' || !root.category.trim()) {
    errors.push('TEMPLATE_CATEGORY_MISSING');
  }
  if (!Array.isArray(root.params) || !root.params.some((p) => p && typeof p === 'object' && (p as Record<string, unknown>).field === 'host')) {
    errors.push('TEMPLATE_HOST_PARAM_MISSING');
  }
  if (!Array.isArray(root.metrics) || root.metrics.length === 0) {
    errors.push('TEMPLATE_METRICS_EMPTY');
    return { valid: false, app: expectedApp, yamlHash, errors, warnings, metricGroups: [] };
  }

  const secretViolations = scanObjectForLiteralSecrets(root);
  if (secretViolations.length > 0) {
    errors.push(`TEMPLATE_LITERAL_SECRET_DENIED:${secretViolations[0]}`);
  }

  const metricGroups: TemplateContractValidationResult['metricGroups'] = [];
  const metricsByName = new Map<string, Record<string, unknown>>();
  const seenDisplayIds = new Set<string>();

  for (const rawMetric of root.metrics) {
    if (!rawMetric || typeof rawMetric !== 'object' || Array.isArray(rawMetric)) {
      errors.push('TEMPLATE_METRIC_ENTRY_INVALID');
      continue;
    }
    const metric = rawMetric as Record<string, unknown>;
    const name = typeof metric.name === 'string' ? metric.name.trim() : '';
    const priority = metric.priority;
    const protocol = typeof metric.protocol === 'string' ? metric.protocol.trim() : '';
    const fields = Array.isArray(metric.fields) ? metric.fields : [];

    if (!name) {
      errors.push('TEMPLATE_METRIC_NAME_MISSING');
      continue;
    }
    if (metricsByName.has(name)) {
      errors.push(`TEMPLATE_DUPLICATE_METRIC_GROUP:${name}`);
      continue;
    }
    metricsByName.set(name, metric);

    const dId = displayId(name);
    if (seenDisplayIds.has(dId)) {
      errors.push(`TEMPLATE_DISPLAY_ID_COLLISION:${name}`);
    }
    seenDisplayIds.add(dId);

    if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 127) {
      errors.push(`TEMPLATE_INVALID_PRIORITY:${name}`);
    }
    if (!protocol) {
      errors.push(`TEMPLATE_MISSING_PROTOCOL:${name}`);
    }
    if (fields.length === 0) {
      errors.push(`TEMPLATE_EMPTY_FIELDS:${name}`);
    }

    const fieldNames = new Set<string>();
    for (const rawField of fields) {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) {
        errors.push(`TEMPLATE_INVALID_FIELD:${name}`);
        continue;
      }
      const fieldName = typeof (rawField as Record<string, unknown>).field === 'string'
        ? String((rawField as Record<string, unknown>).field).trim()
        : '';
      if (!fieldName) {
        errors.push(`TEMPLATE_FIELD_NAME_MISSING:${name}`);
        continue;
      }
      if (fieldNames.has(fieldName)) {
        errors.push(`TEMPLATE_DUPLICATE_FIELD:${name}.${fieldName}`);
      }
      fieldNames.add(fieldName);
    }

    metricGroups.push({
      name,
      priority: typeof priority === 'number' ? priority : -1,
      visible: metric.visible !== false,
      protocol,
      fieldCount: fields.length,
    });
  }

  // Tier 1 Slide platform contract enforcement.
  if (ALLOWED_HERTZBEAT_APP_SET.has(expectedApp)) {
    const tier1App = expectedApp as HertzBeatMetricApp;
    const expectedAvail = tier1App === 'huawei_switch' || tier1App === 'snmp_if_mib' ? 'system' : 'basic';
    const expectedProto = tier1App === 'huawei_switch' || tier1App === 'snmp_if_mib'
      ? 'snmp'
      : tier1App === 'linux' || tier1App === 'ubuntu' || tier1App === 'centos'
        ? 'ssh'
        : 'jdbc';

    const p0 = metricGroups.filter((g) => g.priority === 0);
    if (p0.length !== 1 || p0[0].name !== expectedAvail || p0[0].protocol !== expectedProto) {
      errors.push(`TIER1_AVAILABILITY_CONTRACT_BROKEN: expected priority=0 group=${expectedAvail} protocol=${expectedProto}`);
    }
    // Enforce protocol consistency and placeholder-only target host/url across ALL metric groups (prevents SSRF & credential exfiltration).
    const paramFieldSet = new Set(
      (root.params as Array<Record<string, unknown>>)
        .map((p) => (p && typeof p === 'object' && typeof p.field === 'string' ? p.field : ''))
        .filter(Boolean),
    );
    const requiredParams = expectedProto === 'snmp'
      ? ['host', 'port']
      : ['host', 'port', 'username', 'password'];
    for (const reqParam of requiredParams) {
      if (!paramFieldSet.has(reqParam)) errors.push(`TIER1_REQUIRED_PARAM_MISSING:${reqParam}`);
    }
    for (const [mName, metric] of metricsByName.entries()) {
      const proto = typeof metric.protocol === 'string' ? metric.protocol.trim() : '';
      if (proto !== expectedProto) {
        errors.push(`TIER1_PROTOCOL_MISMATCH:${mName}:${proto}`);
      }
      const protoCfg = metric[proto];
      if (protoCfg && typeof protoCfg === 'object' && !Array.isArray(protoCfg)) {
        scanProtocolTargetEndpoints(protoCfg, `${mName}.${proto}`, errors);
      }
    }

    const parsedGroups = parseAppDefineGroups(root, tier1App);
    if (!parsedGroups || parsedGroups.length !== metricGroups.length) {
      errors.push('TIER1_DEFINE_PARSER_INCOMPATIBLE');
    }

    for (const desc of describeHertzBeatMetrics(tier1App, true)) {
      const def = findHertzBeatMetric(tier1App, desc.id);
      if (!def) continue;
      const metric = metricsByName.get(def.group);
      if (!metric) {
        errors.push(`TIER1_REQUIRED_GROUP_MISSING:${def.group}`);
        continue;
      }
      const fields = Array.isArray(metric.fields) ? metric.fields as Array<Record<string, unknown>> : [];
      const field = fields.find((f) => f && f.field === def.field);
      if (!field) {
        errors.push(`TIER1_REQUIRED_FIELD_MISSING:${def.group}.${def.field}`);
        continue;
      }
      if (def.valueType === 'number' && field.type !== 0) {
        errors.push(`TIER1_FIELD_TYPE_MISMATCH:${def.group}.${def.field}`);
      }
      if ((def.numericType === 'percent' || def.numericType === 'duration') && field.unit !== def.unit) {
        errors.push(`TIER1_FIELD_UNIT_MISMATCH:${def.group}.${def.field}`);
      }
      if (def.dimension) {
        const dimField = fields.find((f) => f && f.field === def.dimension!.id);
        if (!dimField || dimField.label !== true) {
          errors.push(`TIER1_DIMENSION_LABEL_MISSING:${def.group}.${def.dimension.id}`);
        }
      }
    }

    if (isDatabaseApp(tier1App)) {
      for (const reqGroup of DB_REQUIRED_INTERNAL_GROUPS[tier1App]) {
        const metric = metricsByName.get(reqGroup.group);
        if (!metric) {
          errors.push(`TIER1_DB_INTERNAL_GROUP_MISSING:${reqGroup.group}`);
          continue;
        }
        const fields = Array.isArray(metric.fields) ? metric.fields as Array<Record<string, unknown>> : [];
        for (const reqField of reqGroup.requiredFields) {
          if (!fields.some((f) => f && f.field === reqField)) {
            errors.push(`TIER1_DB_INTERNAL_FIELD_MISSING:${reqGroup.group}.${reqField}`);
          }
        }
      }
    }
  } else {
    warnings.push('NON_TIER1_APP_TEMPLATE:仅执行通用 YAML、凭据安全与结构校验');
  }

  return {
    valid: errors.length === 0,
    app: expectedApp,
    yamlHash,
    errors,
    warnings,
    metricGroups,
  };
}

export function computeBoundedTemplateDiff(beforeYaml: string, afterYaml: string, maxLines = 120): TemplateDiffSummary {
  const beforeLines = beforeYaml.replace(/\r\n/g, '\n').split('\n');
  const afterLines = afterYaml.replace(/\r\n/g, '\n').split('\n');
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  const diffLines: string[] = [];
  let addedLines = 0;
  let removedLines = 0;

  // Compact contextual line diff bounded to avoid huge chat payloads.
  let i = 0;
  let j = 0;
  while (i < beforeLines.length || j < afterLines.length) {
    if (i < beforeLines.length && j < afterLines.length && beforeLines[i] === afterLines[j]) {
      i++;
      j++;
      continue;
    }
    // Look ahead up to 12 lines for resync.
    let syncBefore = -1;
    let syncAfter = -1;
    for (let look = 1; look <= 12; look++) {
      if (i + look < beforeLines.length && j < afterLines.length && beforeLines[i + look] === afterLines[j]) {
        syncBefore = i + look;
        break;
      }
      if (j + look < afterLines.length && i < beforeLines.length && beforeLines[i] === afterLines[j + look]) {
        syncAfter = j + look;
        break;
      }
    }
    if (syncBefore !== -1) {
      while (i < syncBefore) {
        removedLines++;
        if (diffLines.length < maxLines) diffLines.push(`-${i + 1}: ${beforeLines[i]}`);
        i++;
      }
    } else if (syncAfter !== -1) {
      while (j < syncAfter) {
        addedLines++;
        if (diffLines.length < maxLines) diffLines.push(`+${j + 1}: ${afterLines[j]}`);
        j++;
      }
    } else {
      if (i < beforeLines.length) {
        removedLines++;
        if (diffLines.length < maxLines) diffLines.push(`-${i + 1}: ${beforeLines[i]}`);
        i++;
      }
      if (j < afterLines.length) {
        addedLines++;
        if (diffLines.length < maxLines) diffLines.push(`+${j + 1}: ${afterLines[j]}`);
        j++;
      }
    }
    if (addedLines + removedLines > maxLen * 2) break;
  }

  const changed = addedLines > 0 || removedLines > 0;
  const bounded = truncateUtf8Bytes(diffLines.join('\n'), MAX_PREVIEW_BYTES);
  return {
    changed,
    addedLines,
    removedLines,
    preview: bounded.text,
    truncated: addedLines + removedLines > diffLines.length || bounded.truncated,
  };
}

export class HertzBeatTemplateService {
  constructor(private readonly deps: HertzBeatTemplateServiceDeps = {}) {}

  private async resolveClient(): Promise<{ runtime: ActiveHertzBeatRuntime; client: HertzBeatClient }> {
    const resolveRuntime = this.deps.resolveRuntime ?? (() => hertzBeatRuntime.resolve());
    const inspectConfigState = this.deps.inspectConfigState ?? (() => hertzBeatRuntime.inspectConfigState());
    const runtime = await resolveRuntime().catch(() => {
      throw new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
    });
    if (!runtime?.client) {
      const state = await inspectConfigState().catch(() => 'error' as const);
      if (state === 'disabled' || state === 'absent') {
        throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
      }
      throw new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
    }
    return { runtime, client: runtime.client };
  }

  private requirePool(): Pool {
    const pool = (this.deps.poolProvider ?? (() => dbConnection.getPool()))();
    if (!pool) throw new InventoryActionError(503, 'PLATFORM_DB_UNAVAILABLE');
    return pool;
  }

  async listSnapshots(app: string): Promise<TemplateSnapshotMeta[]> {
    const pool = (this.deps.poolProvider ?? (() => dbConnection.getPool()))();
    if (!pool) return [];
    const indexKey = `${SNAPSHOT_INDEX_KEY_PREFIX}${app}`;
    try {
      const [rows] = await pool.execute<RowDataPacket[]>(
        'SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1',
        [indexKey],
      );
      if (!rows[0]?.config_value) return [];
      const parsed = JSON.parse(String(rows[0].config_value));
      return Array.isArray(parsed) ? parsed as TemplateSnapshotMeta[] : [];
    } catch {
      return [];
    }
  }

  private async readSnapshotIndexStrict(
    executor: Pick<Pool, 'execute'>,
    app: string,
    forUpdate = false,
  ): Promise<TemplateSnapshotMeta[]> {
    const indexKey = `${SNAPSHOT_INDEX_KEY_PREFIX}${app}`;
    const sql = forUpdate
      ? 'SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1 FOR UPDATE'
      : 'SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1';
    const [rows] = await executor.execute<RowDataPacket[]>(sql, [indexKey]);
    if (!rows[0]?.config_value) return [];
    const parsed = JSON.parse(String(rows[0].config_value));
    if (!Array.isArray(parsed)) throw new InventoryActionError(500, 'TEMPLATE_SNAPSHOT_INDEX_CORRUPTED');
    return parsed as TemplateSnapshotMeta[];
  }

  private async saveSnapshot(
    app: string,
    yamlText: string,
    actor: ActorContext,
    note: string | null,
    protectSnapshotId?: string,
  ): Promise<TemplateSnapshotMeta> {
    const pool = this.requirePool();
    const nowMs = (this.deps.now ?? Date.now)();
    // Keep config_key strictly <= 100 chars (`hertzbeat.tpl_snap.` (19) + <=32 + '-' + ~9 + '-' + 8 <= 70).
    const snapshotId = `${app.slice(0, 32)}-${nowMs.toString(36)}-${randomUUID().slice(0, 8)}`;
    const yamlHash = hashTemplateYaml(yamlText);
    const yamlGz = gzipSync(Buffer.from(yamlText, 'utf8')).toString('base64');
    const meta: TemplateSnapshotMeta = {
      snapshotId,
      app,
      yamlHash,
      savedAt: new Date(nowMs).toISOString(),
      savedBy: actor.username,
      note,
    };
    const payload: StoredSnapshotPayload = { ...meta, encoding: 'gzip+base64', yamlGz };
    const serializedPayload = JSON.stringify(payload);
    if (Buffer.byteLength(serializedPayload, 'utf8') > MAX_SNAPSHOT_JSON_BYTES) {
      throw new InventoryActionError(400, 'TEMPLATE_SNAPSHOT_TOO_LARGE');
    }
    const snapKey = `${SNAPSHOT_KEY_PREFIX}${snapshotId}`;
    const indexKey = `${SNAPSHOT_INDEX_KEY_PREFIX}${app}`;

    const runSave = async (exec: Pick<Pool, 'execute'>, forUpdate: boolean) => {
      let existing: TemplateSnapshotMeta[];
      try {
        existing = await this.readSnapshotIndexStrict(exec, app, forUpdate);
      } catch (err) {
        if (err instanceof InventoryActionError) throw err;
        throw new InventoryActionError(503, 'TEMPLATE_SNAPSHOT_INDEX_UNAVAILABLE');
      }
      const combined = [meta, ...existing.filter((item) => item.snapshotId !== snapshotId)];
      let retained = combined.slice(0, MAX_SNAPSHOTS_PER_APP);
      let evicted = combined.slice(MAX_SNAPSHOTS_PER_APP);
      if (protectSnapshotId && evicted.some((item) => item.snapshotId === protectSnapshotId)) {
        const protectedItem = evicted.find((item) => item.snapshotId === protectSnapshotId)!;
        const dropCandidate = retained[retained.length - 1];
        retained = [...retained.slice(0, -1), protectedItem];
        evicted = [
          ...(dropCandidate ? [dropCandidate] : []),
          ...evicted.filter((item) => item.snapshotId !== protectSnapshotId),
        ];
      }
      await exec.execute(
        `INSERT INTO system_config (config_key, config_value, value_type, description, updated_by)
         VALUES (?, ?, 'json', ?, ?)
         ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_by = VALUES(updated_by)`,
        [snapKey, serializedPayload, `HertzBeat template rollback snapshot (${app})`, actor.userId],
      );
      await exec.execute(
        `INSERT INTO system_config (config_key, config_value, value_type, description, updated_by)
         VALUES (?, ?, 'json', ?, ?)
         ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_by = VALUES(updated_by)`,
        [indexKey, JSON.stringify(retained), `HertzBeat template snapshot index (${app})`, actor.userId],
      );
      for (const old of evicted) {
        if (old.snapshotId === protectSnapshotId) continue;
        await exec.execute('DELETE FROM system_config WHERE config_key = ?', [`${SNAPSHOT_KEY_PREFIX}${old.snapshotId}`]).catch(() => undefined);
      }
    };

    if (typeof (pool as { getConnection?: unknown }).getConnection === 'function') {
      const conn: PoolConnection = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await runSave(conn, true);
        await conn.commit();
      } catch (err) {
        await conn.rollback().catch(() => undefined);
        throw err;
      } finally {
        conn.release();
      }
    } else {
      await runSave(pool, false);
    }
    return meta;
  }

  private async loadSnapshot(app: string, snapshotId: string): Promise<{ meta: TemplateSnapshotMeta; yaml: string }> {
    const pool = this.requirePool();
    const snapKey = `${SNAPSHOT_KEY_PREFIX}${snapshotId}`;
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1',
      [snapKey],
    );
    if (!rows[0]?.config_value) {
      throw new InventoryActionError(404, 'TEMPLATE_SNAPSHOT_NOT_FOUND');
    }
    let parsed: StoredSnapshotPayload;
    try {
      parsed = JSON.parse(String(rows[0].config_value)) as StoredSnapshotPayload;
    } catch {
      throw new InventoryActionError(500, 'TEMPLATE_SNAPSHOT_CORRUPTED');
    }
    if (parsed.app !== app || parsed.encoding !== 'gzip+base64' || typeof parsed.yamlGz !== 'string') {
      throw new InventoryActionError(400, 'TEMPLATE_SNAPSHOT_APP_MISMATCH');
    }
    let yaml: string;
    try {
      yaml = gunzipSync(Buffer.from(parsed.yamlGz, 'base64'), { maxOutputLength: MAX_TEMPLATE_YAML_BYTES }).toString('utf8');
    } catch {
      throw new InventoryActionError(500, 'TEMPLATE_SNAPSHOT_CORRUPTED');
    }
    if (typeof parsed.yamlHash !== 'string' || hashTemplateYaml(yaml) !== parsed.yamlHash) {
      throw new InventoryActionError(500, 'TEMPLATE_SNAPSHOT_CORRUPTED');
    }
    return {
      meta: {
        snapshotId: parsed.snapshotId,
        app: parsed.app,
        yamlHash: parsed.yamlHash,
        savedAt: parsed.savedAt,
        savedBy: parsed.savedBy,
        note: parsed.note ?? null,
      },
      yaml,
    };
  }

  async getTemplate(
    app: string,
    options: { includeYaml?: boolean; offsetLine?: number; maxLines?: number } = {},
  ) {
    if (!isSafeHertzBeatAppName(app)) {
      throw new InventoryActionError(400, 'INVALID_APP_NAME');
    }
    const { client } = await this.resolveClient();
    const ymlRes = await client.getAppDefineYml(app);
    if (ymlRes.kind !== 'found') {
      if (ymlRes.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      if (ymlRes.kind === 'not_found') throw new InventoryActionError(404, 'TEMPLATE_NOT_FOUND');
      throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    const validation = validateHertzBeatTemplateContract(app, ymlRes.data);
    const snapshots = await this.listSnapshots(app);
    const allLines = ymlRes.data.replace(/\r\n/g, '\n').split('\n');
    const includeYaml = options.includeYaml === true;
    const offsetLine = Math.max(1, options.offsetLine ?? 1);
    const maxLines = Math.min(Math.max(options.maxLines ?? 200, 1), 400);
    const slice = includeYaml ? allLines.slice(offsetLine - 1, offsetLine - 1 + maxLines) : [];
    const boundedSlice = includeYaml ? truncateUtf8Bytes(redactTemplateYamlLines(slice.join('\n')), MAX_PREVIEW_BYTES) : null;
    return {
      app,
      yamlHash: validation.yamlHash,
      totalLines: allLines.length,
      totalBytes: Buffer.byteLength(ymlRes.data, 'utf8'),
      contractValid: validation.valid,
      contractErrors: validation.errors,
      metricGroups: validation.metricGroups,
      recentSnapshots: snapshots.slice(0, 5),
      ...(includeYaml && boundedSlice
        ? {
            yamlSlice: {
              startLine: offsetLine,
              endLine: offsetLine + slice.length - 1,
              hasMore: offsetLine - 1 + slice.length < allLines.length || boundedSlice.truncated,
              content: boundedSlice.text,
            },
          }
        : {}),
    };
  }

  private buildPreviewResult(
    app: string,
    currentYaml: string,
    proposedYaml: string,
    monitorsRes: Awaited<ReturnType<HertzBeatClient['listMonitorsByApp']>>,
  ) {
    const validation = validateHertzBeatTemplateContract(app, proposedYaml);
    const unsafeForDiff = validation.errors.some((e) =>
      e.startsWith('TEMPLATE_LITERAL_SECRET_DENIED') || e === 'TEMPLATE_YAML_TOO_LARGE' || e.startsWith('TEMPLATE_YAML_'),
    );
    const currentHash = hashTemplateYaml(currentYaml);
    const diff: TemplateDiffSummary = unsafeForDiff
      ? { changed: false, addedLines: 0, removedLines: 0, preview: '', truncated: false }
      : computeBoundedTemplateDiff(redactTemplateYamlLines(currentYaml), redactTemplateYamlLines(proposedYaml));
    const affectedMonitorCount = monitorsRes.kind === 'found' ? monitorsRes.data.length : null;
    return {
      app,
      valid: validation.valid,
      errors: validation.errors,
      warnings: validation.warnings,
      currentHash,
      proposedHash: validation.yamlHash,
      affectedMonitorCount,
      diff,
      metricGroupsCount: validation.metricGroups.length,
    };
  }

  async previewTemplateChange(app: string, proposedYaml: string, expectedCurrentHash?: string) {
    if (!isSafeHertzBeatAppName(app)) {
      throw new InventoryActionError(400, 'INVALID_APP_NAME');
    }
    const { client } = await this.resolveClient();
    const [currentRes, monitorsRes] = await Promise.all([
      client.getAppDefineYml(app),
      client.listMonitorsByApp(app),
    ]);
    if (currentRes.kind !== 'found') {
      if (currentRes.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      if (currentRes.kind === 'not_found') throw new InventoryActionError(404, 'TEMPLATE_NOT_FOUND');
      throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    const currentHash = hashTemplateYaml(currentRes.data);
    if (expectedCurrentHash && expectedCurrentHash.trim().toLowerCase() !== currentHash) {
      throw new InventoryActionError(409, 'TEMPLATE_CONCURRENT_MODIFICATION', { currentHash });
    }
    return this.buildPreviewResult(app, currentRes.data, proposedYaml, monitorsRes);
  }

  async previewTemplateEdits(app: string, edits: readonly TemplateYamlEdit[], expectedCurrentHash?: string) {
    if (!isSafeHertzBeatAppName(app)) {
      throw new InventoryActionError(400, 'INVALID_APP_NAME');
    }
    const { client } = await this.resolveClient();
    const [currentRes, monitorsRes] = await Promise.all([
      client.getAppDefineYml(app),
      client.listMonitorsByApp(app),
    ]);
    if (currentRes.kind !== 'found') {
      if (currentRes.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      if (currentRes.kind === 'not_found') throw new InventoryActionError(404, 'TEMPLATE_NOT_FOUND');
      throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    const currentHash = hashTemplateYaml(currentRes.data);
    if (expectedCurrentHash && expectedCurrentHash.trim().toLowerCase() !== currentHash) {
      throw new InventoryActionError(409, 'TEMPLATE_CONCURRENT_MODIFICATION', { currentHash });
    }
    const proposedYaml = applyTemplateEdits(currentRes.data, edits);
    return this.buildPreviewResult(app, currentRes.data, proposedYaml, monitorsRes);
  }

  async applyTemplate(
    actor: ActorContext,
    input: {
      app: string;
      yaml?: string;
      edits?: readonly TemplateYamlEdit[];
      expectedYamlHash: string;
      expectedCurrentHash?: string;
      note?: string;
    },
  ) {
    const hasYaml = input.yaml !== undefined;
    const hasEdits = input.edits !== undefined;
    if (hasYaml === hasEdits || (hasYaml && typeof input.yaml !== 'string') || (hasEdits && !Array.isArray(input.edits))) {
      throw new InventoryActionError(400, 'TEMPLATE_INPUT_AMBIGUOUS');
    }
    let preValidation: ReturnType<typeof validateHertzBeatTemplateContract> | null = null;
    if (hasYaml) {
      preValidation = validateHertzBeatTemplateContract(input.app, input.yaml!);
      if (!preValidation.valid) {
        throw new InventoryActionError(400, 'TEMPLATE_CONTRACT_VIOLATION', { errors: preValidation.errors });
      }
      if (preValidation.yamlHash !== input.expectedYamlHash.trim().toLowerCase()) {
        throw new InventoryActionError(409, 'TEMPLATE_HASH_MISMATCH');
      }
    } else if (!isSafeHertzBeatAppName(input.app)) {
      throw new InventoryActionError(400, 'INVALID_APP_NAME');
    }

    const { runtime, client } = await this.resolveClient();
    const [currentRes, monitorsRes] = await Promise.all([
      client.getAppDefineYml(input.app),
      client.listMonitorsByApp(input.app),
    ]);
    if (currentRes.kind !== 'found') {
      if (currentRes.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      if (currentRes.kind === 'not_found') throw new InventoryActionError(404, 'TEMPLATE_NOT_FOUND');
      throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    const currentHash = hashTemplateYaml(currentRes.data);
    if (input.expectedCurrentHash && input.expectedCurrentHash.trim().toLowerCase() !== currentHash) {
      throw new InventoryActionError(409, 'TEMPLATE_CONCURRENT_MODIFICATION', { currentHash });
    }

    const resolvedYaml = hasYaml ? input.yaml! : applyTemplateEdits(currentRes.data, input.edits!);
    const validation = preValidation ?? validateHertzBeatTemplateContract(input.app, resolvedYaml);
    if (!validation.valid) {
      throw new InventoryActionError(400, 'TEMPLATE_CONTRACT_VIOLATION', { errors: validation.errors });
    }
    if (validation.yamlHash !== input.expectedYamlHash.trim().toLowerCase()) {
      throw new InventoryActionError(409, 'TEMPLATE_HASH_MISMATCH');
    }

    const snapshot = await this.saveSnapshot(input.app, currentRes.data, actor, input.note?.trim() || 'pre-apply auto backup');
    const applied = await client.applyAppDefineYml(resolvedYaml);
    const logConfig = this.deps.logConfigChange ?? auditLogManager.logConfigChange.bind(auditLogManager);

    if (applied.kind !== 'found') {
      await logConfig({
        userId: String(actor.userId),
        username: actor.username,
        configKey: `hertzbeat.template.${input.app}`,
        oldValue: { yamlHash: currentHash, snapshotId: snapshot.snapshotId },
        newValue: { yamlHash: validation.yamlHash },
        clientIp: AGENT_TOOL_CLIENT_IP,
        result: 'failure',
        errorMessage: applied.kind === 'auth_failed' ? 'HERTZBEAT_AUTH_FAILED' : 'HERTZBEAT_TEMPLATE_APPLY_FAILED',
      }).catch(() => undefined);
      if (applied.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      throw new InventoryActionError(502, 'HERTZBEAT_TEMPLATE_APPLY_FAILED');
    }

    runtime.readCache?.clear();
    await logConfig({
      userId: String(actor.userId),
      username: actor.username,
      configKey: `hertzbeat.template.${input.app}`,
      oldValue: { yamlHash: currentHash, snapshotId: snapshot.snapshotId },
      newValue: { yamlHash: validation.yamlHash, note: input.note?.trim() || null },
      clientIp: AGENT_TOOL_CLIENT_IP,
    }).catch(() => undefined);

    return {
      applied: true,
      app: input.app,
      snapshotId: snapshot.snapshotId,
      previousHash: currentHash,
      newHash: validation.yamlHash,
      affectedMonitorCount: monitorsRes.kind === 'found' ? monitorsRes.data.length : null,
      cacheCleared: Boolean(runtime.readCache),
    };
  }

  async rollbackTemplate(actor: ActorContext, input: { app: string; snapshotId: string }) {
    if (!isSafeHertzBeatAppName(input.app)) {
      throw new InventoryActionError(400, 'INVALID_APP_NAME');
    }
    const { meta, yaml } = await this.loadSnapshot(input.app, input.snapshotId.trim());
    const validation = validateHertzBeatTemplateContract(input.app, yaml);
    if (!validation.valid) {
      throw new InventoryActionError(400, 'TEMPLATE_SNAPSHOT_CONTRACT_INVALID', { errors: validation.errors });
    }
    const { runtime, client } = await this.resolveClient();
    const currentRes = await client.getAppDefineYml(input.app);
    const currentHash = currentRes.kind === 'found' ? hashTemplateYaml(currentRes.data) : null;
    let preRollbackSnapshotId: string | null = null;
    if (currentRes.kind === 'found') {
      const saved = await this.saveSnapshot(
        input.app,
        currentRes.data,
        actor,
        `pre-rollback backup before restoring ${meta.snapshotId}`,
        meta.snapshotId,
      );
      preRollbackSnapshotId = saved.snapshotId;
    }

    const applied = await client.applyAppDefineYml(yaml);
    const logConfig = this.deps.logConfigChange ?? auditLogManager.logConfigChange.bind(auditLogManager);
    if (applied.kind !== 'found') {
      runtime.readCache?.clear();
      const errCode = applied.kind === 'auth_failed' ? 'HERTZBEAT_AUTH_FAILED' : 'HERTZBEAT_TEMPLATE_ROLLBACK_FAILED';
      await logConfig({
        userId: String(actor.userId),
        username: actor.username,
        configKey: `hertzbeat.template.${input.app}.rollback`,
        oldValue: { yamlHash: currentHash, preRollbackSnapshotId },
        newValue: { restoredSnapshotId: meta.snapshotId, yamlHash: meta.yamlHash },
        clientIp: AGENT_TOOL_CLIENT_IP,
        result: 'failure',
        errorMessage: errCode,
      }).catch(() => undefined);
      throw new InventoryActionError(502, errCode);
    }

    runtime.readCache?.clear();
    await logConfig({
      userId: String(actor.userId),
      username: actor.username,
      configKey: `hertzbeat.template.${input.app}.rollback`,
      oldValue: { yamlHash: currentHash, preRollbackSnapshotId },
      newValue: { restoredSnapshotId: meta.snapshotId, yamlHash: meta.yamlHash },
      clientIp: AGENT_TOOL_CLIENT_IP,
    }).catch(() => undefined);

    return {
      rolledBack: true,
      app: input.app,
      restoredSnapshotId: meta.snapshotId,
      restoredHash: meta.yamlHash,
      preRollbackSnapshotId,
      cacheCleared: Boolean(runtime.readCache),
    };
  }
}

export const hertzBeatTemplateService = new HertzBeatTemplateService();
