import { dbConnection } from '../db-connection.js';
import { isBlockedScanIp } from './database-network-scan-policy.js';

export const AGENT_EXECUTION_CONFIG_KEYS = Object.freeze({
  approvalEnabled: 'agent_tool_approval_enabled',
  restrictedNetworkEnabled: 'agent_sandbox_network_enabled',
  allowPlaintextCredentials: 'agent_plaintext_credentials_enabled',
  directScanAllowedCidrs: 'agent_direct_scan_allowed_cidrs',
});

const DESCRIPTIONS = Object.freeze({
  approvalEnabled: 'Require approval before Agent code execution, network discovery, server bootstrap, and template updates',
  restrictedNetworkEnabled: 'Allow Agent code execution to request the dedicated restricted sandbox network',
  allowPlaintextCredentials: 'Allow passing password or private_key directly to credential-bearing Agent tools (for trusted local/intranet LLMs)',
  directScanAllowedCidrs: 'Comma-separated IPv4 CIDR allowlist for in-process database/SSH network discovery',
});

export const DEFAULT_DIRECT_SCAN_ALLOWED_CIDRS: readonly string[] = Object.freeze([
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
]);

const MAX_DIRECT_SCAN_CIDRS = 32;
const IPV4_CIDR_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\/(0|[1-9]\d?)$/;

export function normalizeDirectScanCidr(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = IPV4_CIDR_RE.exec(trimmed);
  if (!match) return null;
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (prefix < 8 || prefix > 32) return null;
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  const ip = ((((octets[0] * 256) + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
  const blockSize = 2 ** (32 - prefix);
  const start = Math.floor(ip / blockSize) * blockSize;
  if (start !== ip) return null;
  const end = (start + blockSize - 1) >>> 0;
  // Reject allowlists that exclusively target blocked ranges (0/8, 127/8, 169.254/16, cloud IMDS, >=224).
  if (isBlockedScanIp(start) && isBlockedScanIp(end)) return null;
  return `${octets.join('.')}/${prefix}`;
}

export function normalizeDirectScanAllowedCidrs(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_DIRECT_SCAN_CIDRS) return null;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    const cidr = normalizeDirectScanCidr(item);
    if (!cidr) return null;
    if (!seen.has(cidr)) {
      seen.add(cidr);
      normalized.push(cidr);
    }
  }
  return normalized;
}

function parseStoredCidrs(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const entries = raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  return normalizeDirectScanAllowedCidrs(entries) ?? [];
}

interface ConfigExecutor { execute(sql: string, values?: unknown[]): Promise<[any, unknown?]>; }
export type AgentExecutionConfigReason = 'EXECUTION_CONFIG_READY' | 'EXECUTION_CONFIG_UNAVAILABLE' | 'EXECUTION_CONFIG_UPDATED';
export interface AgentExecutionConfigState {
  approvalEnabled: boolean;
  restrictedNetworkEnabled: boolean;
  allowPlaintextCredentials?: boolean;
  directScanAllowedCidrs?: string[];
  reasonCode: AgentExecutionConfigReason;
}
export interface AgentExecutionConfigUpdate {
  approvalEnabled?: boolean;
  restrictedNetworkEnabled?: boolean;
  allowPlaintextCredentials?: boolean;
  directScanAllowedCidrs?: string[];
}

const strictBoolean = (v: unknown): boolean | undefined => (v === 'true' ? true : v === 'false' ? false : undefined);
const UNAVAILABLE_FALLBACK: AgentExecutionConfigState = {
  approvalEnabled: true,
  restrictedNetworkEnabled: false,
  allowPlaintextCredentials: false,
  directScanAllowedCidrs: [],
  reasonCode: 'EXECUTION_CONFIG_UNAVAILABLE',
};

export class AgentExecutionConfigService {
  constructor(private readonly executorProvider: () => ConfigExecutor | null = () => dbConnection.getPool() as ConfigExecutor | null) {}

  async get(): Promise<AgentExecutionConfigState> {
    const executor = this.executorProvider();
    if (!executor) return { ...UNAVAILABLE_FALLBACK, directScanAllowedCidrs: [] };
    try {
      const [rows] = await executor.execute(
        `SELECT config_key, config_value FROM system_config WHERE config_key IN (?, ?, ?, ?)`,
        [
          AGENT_EXECUTION_CONFIG_KEYS.approvalEnabled,
          AGENT_EXECUTION_CONFIG_KEYS.restrictedNetworkEnabled,
          AGENT_EXECUTION_CONFIG_KEYS.allowPlaintextCredentials,
          AGENT_EXECUTION_CONFIG_KEYS.directScanAllowedCidrs,
        ],
      );
      const rawValues = new Map<string, unknown>();
      for (const row of (Array.isArray(rows) ? rows : []) as Array<Record<string, unknown>>) {
        rawValues.set(String(row.config_key), row.config_value);
      }
      const approvalEnabled = strictBoolean(rawValues.get(AGENT_EXECUTION_CONFIG_KEYS.approvalEnabled));
      const restrictedNetworkEnabled = strictBoolean(rawValues.get(AGENT_EXECUTION_CONFIG_KEYS.restrictedNetworkEnabled));
      const allowPlaintextCredentials = rawValues.has(AGENT_EXECUTION_CONFIG_KEYS.allowPlaintextCredentials)
        ? (strictBoolean(rawValues.get(AGENT_EXECUTION_CONFIG_KEYS.allowPlaintextCredentials)) ?? false)
        : true;
      const directScanAllowedCidrs = rawValues.has(AGENT_EXECUTION_CONFIG_KEYS.directScanAllowedCidrs)
        ? parseStoredCidrs(rawValues.get(AGENT_EXECUTION_CONFIG_KEYS.directScanAllowedCidrs))
        : [...DEFAULT_DIRECT_SCAN_ALLOWED_CIDRS];
      if (approvalEnabled === undefined || restrictedNetworkEnabled === undefined) {
        return {
          approvalEnabled: approvalEnabled ?? true,
          restrictedNetworkEnabled: restrictedNetworkEnabled ?? false,
          allowPlaintextCredentials: false,
          directScanAllowedCidrs: [],
          reasonCode: 'EXECUTION_CONFIG_UNAVAILABLE',
        };
      }
      return {
        approvalEnabled,
        restrictedNetworkEnabled,
        allowPlaintextCredentials,
        directScanAllowedCidrs,
        reasonCode: 'EXECUTION_CONFIG_READY',
      };
    } catch {
      return { ...UNAVAILABLE_FALLBACK, directScanAllowedCidrs: [] };
    }
  }

  async set(update: AgentExecutionConfigUpdate, actorId: number): Promise<AgentExecutionConfigState> {
    const hasField = Boolean(
      update && typeof update === 'object' && !Array.isArray(update)
      && (
        Object.hasOwn(update, 'approvalEnabled')
        || Object.hasOwn(update, 'restrictedNetworkEnabled')
        || Object.hasOwn(update, 'allowPlaintextCredentials')
        || Object.hasOwn(update, 'directScanAllowedCidrs')
      ),
    );
    if (
      !hasField
      || (Object.hasOwn(update, 'approvalEnabled') && typeof update.approvalEnabled !== 'boolean')
      || (Object.hasOwn(update, 'restrictedNetworkEnabled') && typeof update.restrictedNetworkEnabled !== 'boolean')
      || (Object.hasOwn(update, 'allowPlaintextCredentials') && typeof update.allowPlaintextCredentials !== 'boolean')
      || !Number.isSafeInteger(actorId) || actorId <= 0
    ) {
      throw new Error('EXECUTION_CONFIG_UPDATE_INVALID');
    }
    let normalizedCidrs: string[] | undefined;
    if (Object.hasOwn(update, 'directScanAllowedCidrs')) {
      const parsed = normalizeDirectScanAllowedCidrs(update.directScanAllowedCidrs);
      if (parsed === null) throw new Error('DIRECT_SCAN_CIDRS_INVALID');
      normalizedCidrs = parsed;
    }
    const executor = this.executorProvider();
    if (!executor) throw new Error('EXECUTION_CONFIG_UPDATE_FAILED');
    const current = await this.get();
    const next = {
      approvalEnabled: update.approvalEnabled ?? current.approvalEnabled,
      restrictedNetworkEnabled: update.restrictedNetworkEnabled ?? current.restrictedNetworkEnabled,
      allowPlaintextCredentials: update.allowPlaintextCredentials ?? current.allowPlaintextCredentials,
      directScanAllowedCidrs: normalizedCidrs ?? current.directScanAllowedCidrs,
    };
    try {
      const entries: Array<[string, string, 'boolean' | 'string', string]> = [];
      if (update.approvalEnabled !== undefined) {
        entries.push([AGENT_EXECUTION_CONFIG_KEYS.approvalEnabled, String(update.approvalEnabled), 'boolean', DESCRIPTIONS.approvalEnabled]);
      }
      if (update.restrictedNetworkEnabled !== undefined) {
        entries.push([AGENT_EXECUTION_CONFIG_KEYS.restrictedNetworkEnabled, String(update.restrictedNetworkEnabled), 'boolean', DESCRIPTIONS.restrictedNetworkEnabled]);
      }
      if (update.allowPlaintextCredentials !== undefined) {
        entries.push([AGENT_EXECUTION_CONFIG_KEYS.allowPlaintextCredentials, String(update.allowPlaintextCredentials), 'boolean', DESCRIPTIONS.allowPlaintextCredentials]);
      }
      if (normalizedCidrs !== undefined) {
        entries.push([AGENT_EXECUTION_CONFIG_KEYS.directScanAllowedCidrs, normalizedCidrs.join(','), 'string', DESCRIPTIONS.directScanAllowedCidrs]);
      }
      const values: unknown[] = [];
      const placeholders: string[] = [];
      for (const [key, value, valueType, description] of entries) {
        placeholders.push('(?, ?, ?, ?, ?)');
        values.push(key, value, valueType, description, actorId);
      }
      await executor.execute(
        `INSERT INTO system_config (config_key, config_value, value_type, description, updated_by) VALUES ${placeholders.join(', ')} ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), value_type = VALUES(value_type), description = VALUES(description), updated_by = VALUES(updated_by)`,
        values,
      );
      return { ...next, reasonCode: 'EXECUTION_CONFIG_UPDATED' };
    } catch {
      throw new Error('EXECUTION_CONFIG_UPDATE_FAILED');
    }
  }
}

export const agentExecutionConfigService = new AgentExecutionConfigService();
