/**
 * Verified managed-object & alert reference extraction and navigation links for chat replies.
 *
 * Security & anti-hallucination invariant:
 * Only resource IDs explicitly observed in successful tool results (or verified args of
 * succeeded tool calls) within the current session can become clickable links.
 */

import { html, nothing, type TemplateResult } from "lit";
import { icons } from "../../../icons.js";
import { prepareAssistantMarkdown } from "../../src/shared/text/reasoning-tags.ts";
import { readMessageParts } from "../../../../../packages/agent-core/src/message-parts.ts";
import type { ChatItem, MessageGroup } from "../types/chat-types.ts";
import { joinMessageText, normalizeMessage } from "./message-normalizer.ts";

export type ChatResourceKind = "instance" | "server" | "network_device" | "alert";

export interface VerifiedResource {
  kind: ChatResourceKind;
  id: number;
  name?: string;
  host?: string;
}

export interface VerifiedResourceCatalog {
  instances: Map<number, VerifiedResource>;
  servers: Map<number, VerifiedResource>;
  networkDevices: Map<number, VerifiedResource>;
  alerts: Map<number, VerifiedResource>;
}

const MAX_LINKS_PER_GROUP = 12;

const GENERIC_RESOURCE_NAMES = new Set([
  "实例",
  "数据库",
  "数据库实例",
  "服务器",
  "主机",
  "宿主机",
  "节点",
  "设备",
  "网络设备",
  "交换机",
  "路由器",
  "防火墙",
  "网元",
  "告警",
  "instance",
  "database",
  "db",
  "mysql",
  "postgresql",
  "postgres",
  "pg",
  "oracle",
  "dameng",
  "server",
  "host",
  "linux",
  "node",
  "switch",
  "router",
  "firewall",
  "device",
  "network_device",
  "alert",
]);

const FALLBACK_NAME_RE = /^(?:instance|server|network[-_]?device|alert)[-_ ]?\d+$/i;

function createEmptyCatalog(): VerifiedResourceCatalog {
  return {
    instances: new Map(),
    servers: new Map(),
    networkDevices: new Map(),
    alerts: new Map(),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (asRecord(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function mapForKind(
  catalog: VerifiedResourceCatalog,
  kind: ChatResourceKind,
): Map<number, VerifiedResource> {
  switch (kind) {
    case "instance":
      return catalog.instances;
    case "server":
      return catalog.servers;
    case "network_device":
      return catalog.networkDevices;
    case "alert":
      return catalog.alerts;
  }
}

function isPlaceholderName(name: string): boolean {
  return FALLBACK_NAME_RE.test(name);
}

function registerResource(
  catalog: VerifiedResourceCatalog,
  kind: ChatResourceKind,
  rawId: unknown,
  rawName?: unknown,
  rawHost?: unknown,
): void {
  const id = positiveInt(rawId);
  if (id === null) return;
  const name = cleanText(rawName);
  const host = cleanText(rawHost);
  const targetMap = mapForKind(catalog, kind);
  const existing = targetMap.get(id);
  if (!existing) {
    targetMap.set(id, {
      kind,
      id,
      ...(name ? { name } : {}),
      ...(host ? { host } : {}),
    });
    return;
  }
  if (name && (!existing.name || (isPlaceholderName(existing.name) && !isPlaceholderName(name)))) {
    existing.name = name;
  }
  if (host && !existing.host) {
    existing.host = host;
  }
}

function parseResourceKind(value: unknown): ChatResourceKind | null {
  if (value === "instance" || value === "server" || value === "network_device") {
    return value;
  }
  return null;
}

function registerResourceRef(
  catalog: VerifiedResourceCatalog,
  refValue: unknown,
  name?: unknown,
  host?: unknown,
): void {
  const ref = asRecord(refValue);
  if (!ref) return;
  const kind = parseResourceKind(ref.type);
  if (!kind) return;
  registerResource(catalog, kind, ref.id, name, host);
}

function extractResourceDetail(catalog: VerifiedResourceCatalog, itemValue: unknown): void {
  const item = asRecord(itemValue);
  if (!item) return;
  const attrs = asRecord(item.attributes);
  const name = cleanText(item.label) ?? cleanText(item.name);
  const host = cleanText(attrs?.host) ?? cleanText(item.host);
  if (asRecord(item.resource)) {
    registerResourceRef(catalog, item.resource, name, host);
    return;
  }
  const directKind = parseResourceKind(item.type);
  if (directKind) {
    registerResource(catalog, directKind, item.id, name, host);
  }
}

function extractAlertRow(catalog: VerifiedResourceCatalog, alertValue: unknown): void {
  const alert = asRecord(alertValue);
  if (!alert) return;
  registerResource(catalog, "alert", alert.id, alert.title);
  if (alert.instance_id != null || alert.instanceId != null) {
    registerResource(
      catalog,
      "instance",
      alert.instance_id ?? alert.instanceId,
      alert.instance_name ?? alert.instanceName,
    );
  }
  if (alert.server_id != null || alert.serverId != null) {
    registerResource(
      catalog,
      "server",
      alert.server_id ?? alert.serverId,
      alert.server_name ?? alert.serverName ?? alert.server_label,
    );
  }
  if (alert.network_device_id != null || alert.networkDeviceId != null) {
    registerResource(
      catalog,
      "network_device",
      alert.network_device_id ?? alert.networkDeviceId,
      alert.network_device_name ?? alert.networkDeviceName,
    );
  }
}

function extractFromVerifiedArgs(
  catalog: VerifiedResourceCatalog,
  toolName: string,
  args: Record<string, unknown>,
): void {
  const kind = parseResourceKind(args.resourceType ?? args.resource_type);
  if (kind) {
    registerResource(catalog, kind, args.resourceId ?? args.resource_id);
  }
  if (args.instance_id != null || args.instanceId != null) {
    registerResource(catalog, "instance", args.instance_id ?? args.instanceId);
  }
  if (args.serverId != null || args.server_id != null) {
    registerResource(catalog, "server", args.serverId ?? args.server_id);
  }
  if (args.networkDeviceId != null || args.network_device_id != null) {
    registerResource(
      catalog,
      "network_device",
      args.networkDeviceId ?? args.network_device_id,
      args.label ?? args.name,
      args.host,
    );
  }
  if (toolName === "slide_add_network_device" && args.id != null) {
    registerResource(catalog, "network_device", args.id, args.label ?? args.name, args.host);
  }
}

const AUTHORITATIVE_RESOURCE_TOOLS = new Set([
  "list_database_instances",
  "get_instance_summary",
  "get_instance_connection",
  "test_connection",
  "slide_test_connection",
  "add_database",
  "slide_add_database",
  "add_database_batch",
  "slide_add_database_batch",
  "update_db_config",
  "slide_update_db_config",
  "list_server_instances",
  "get_server_metrics",
  "get_server_alerts",
  "analyze_server_health",
  "get_server_diagnostics",
  "list_resources",
  "get_resource_observations",
  "get_resource_relations",
  "diagnose_resource",
  "get_evidence_bundle",
  "get_evidence_item",
  "query_metrics",
  "slide_add_network_device",
  "list_network_devices",
  "list_active_alerts",
  "oracle_ash_report",
  "slide_oracle_ash_report",
  "oracle_awr_report",
  "slide_oracle_awr_report",
  "oracle_tablespace_detail",
  "slide_oracle_tablespace_detail",
]);

const SINGLE_RESOURCE_ARG_VERIFY_TOOLS = new Set([
  "get_instance_summary",
  "get_instance_connection",
  "test_connection",
  "slide_test_connection",
  "slide_update_db_config",
  "update_db_config",
  "get_server_metrics",
  "get_server_alerts",
  "analyze_server_health",
  "get_server_diagnostics",
  "get_resource_observations",
  "get_resource_relations",
  "diagnose_resource",
  "get_evidence_bundle",
  "get_evidence_item",
  "query_metrics",
  "slide_add_network_device",
  "oracle_ash_report",
  "slide_oracle_ash_report",
  "oracle_awr_report",
  "slide_oracle_awr_report",
  "oracle_tablespace_detail",
  "slide_oracle_tablespace_detail",
]);

const TRUNCATED_RESOURCE_DETAIL_TOOLS = new Set([
  "list_resources",
  "diagnose_resource",
  "get_resource_observations",
  "get_resource_relations",
]);

function isFailedToolPayload(parsed: Record<string, unknown>): boolean {
  if (parsed.success === false || parsed.ok === false) return true;
  if (parsed.error != null || parsed.errorCode != null || parsed.error_code != null) return true;
  const status = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
  if (status && status !== "success" && status !== "ok") return true;
  return false;
}

function extractFromTruncatedPreview(
  catalog: VerifiedResourceCatalog,
  toolName: string,
  rawText: string,
): void {
  // Never harvest IDs from unsuccessful or arbitrary-tool outputs.
  if (!AUTHORITATIVE_RESOURCE_TOOLS.has(toolName)) return;
  if (!/^\{\s*"success"\s*:\s*true\b/.test(rawText)) return;
  if (/"(?:errorCode|error_code)"\s*:|"status"\s*:\s*"error"/.test(rawText)) return;

  // Recover unified ResourceDetail items before the 4096-char cutoff for resource tools only.
  let match: RegExpExecArray | null;
  if (TRUNCATED_RESOURCE_DETAIL_TOOLS.has(toolName)) {
    const refItemRe =
      /"resource"\s*:\s*\{\s*"type"\s*:\s*"(instance|server|network_device)"\s*,\s*"id"\s*:\s*(\d+)\s*\}\s*,\s*"label"\s*:\s*"([^"\\]*)"/g;
    while ((match = refItemRe.exec(rawText)) !== null) {
      const kind = parseResourceKind(match[1]);
      if (kind) registerResource(catalog, kind, match[2], match[3]);
    }
  }

  if (toolName === "list_database_instances" || toolName === "get_instance_summary") {
    const instRe = /"id"\s*:\s*(\d+)\s*,\s*"name"\s*:\s*"([^"\\]*)"/g;
    while ((match = instRe.exec(rawText)) !== null) {
      registerResource(catalog, "instance", match[1], match[2]);
    }
  } else if (toolName === "list_server_instances") {
    const srvRe =
      /"id"\s*:\s*(\d+)\s*,\s*"host"\s*:\s*"([^"\\]*)"[^}]*?"label"\s*:\s*"([^"\\]*)"/g;
    while ((match = srvRe.exec(rawText)) !== null) {
      registerResource(catalog, "server", match[1], match[3] || match[2], match[2]);
    }
  }
}

function extractFromToolPayload(
  catalog: VerifiedResourceCatalog,
  toolName: string,
  rawOutput: string | undefined,
  args: Record<string, unknown> | null,
  succeeded: boolean,
  allowEmptyName = false,
): void {
  const normalizedName = toolName.trim().toLowerCase();
  if (!normalizedName ? !allowEmptyName : !AUTHORITATIVE_RESOURCE_TOOLS.has(normalizedName)) {
    return;
  }
  const parsed = rawOutput ? parseJsonObject(rawOutput) : null;

  if (parsed) {
    if (isFailedToolPayload(parsed)) {
      return;
    }
    const payloadSucceeded =
      parsed.success === true || parsed.status === "success" || (succeeded && parsed.success !== false);
    const d = parsed.data !== undefined ? parsed.data : parsed;
    const dObj = asRecord(d);
    const details = asRecord(parsed.details);
    const artifacts = asRecord(parsed.artifacts);

    if (Array.isArray(d)) {
      for (const item of d) {
        const row = asRecord(item);
        if (!row) continue;
        if (asRecord(row.resource)) {
          extractResourceDetail(catalog, row);
          continue;
        }
        if (normalizedName === "list_database_instances" || typeof row.db_type === "string") {
          registerResource(catalog, "instance", row.id, row.name, row.host);
        } else if (
          normalizedName === "list_server_instances" ||
          typeof row.os_type === "string" ||
          (typeof row.host === "string" && typeof row.label === "string" && row.vendor == null)
        ) {
          registerResource(catalog, "server", row.id, row.label ?? row.name ?? row.host, row.host);
        } else if (
          normalizedName === "list_network_devices" ||
          (typeof row.vendor === "string" && (row.snmp_port != null || row.ssh_port != null))
        ) {
          registerResource(
            catalog,
            "network_device",
            row.id,
            row.label ?? row.name ?? row.host,
            row.host,
          );
        } else if (
          normalizedName === "list_active_alerts" ||
          normalizedName === "get_server_alerts"
        ) {
          extractAlertRow(catalog, row);
        }
      }
    } else if (dObj) {
      if (Array.isArray(dObj.instances)) {
        for (const inst of dObj.instances) {
          const row = asRecord(inst);
          if (row && (cleanText(row.name) || positiveInt(row.id) !== null)) {
            registerResource(catalog, "instance", row.id, row.name, row.host);
          }
        }
      }
      if (Array.isArray(dObj.servers)) {
        for (const srv of dObj.servers) {
          const row = asRecord(srv);
          if (row) {
            registerResource(catalog, "server", row.id, row.label ?? row.name ?? row.host, row.host);
          }
        }
      }
      const devices = dObj.networkDevices ?? dObj.network_devices ?? dObj.devices;
      if (Array.isArray(devices)) {
        for (const dev of devices) {
          const row = asRecord(dev);
          if (row) {
            registerResource(
              catalog,
              "network_device",
              row.id,
              row.label ?? row.name ?? row.host,
              row.host,
            );
          }
        }
      }
      if (Array.isArray(dObj.alerts)) {
        for (const alert of dObj.alerts) {
          extractAlertRow(catalog, alert);
        }
      }
      if (Array.isArray(dObj.items)) {
        for (const item of dObj.items) {
          extractResourceDetail(catalog, item);
        }
      }
      if (asRecord(dObj.subject)) {
        registerResourceRef(catalog, dObj.subject);
      }
      if (asRecord(dObj.resource)) {
        extractResourceDetail(catalog, dObj.resource);
      }
      if (Array.isArray(dObj.relatedEvidence)) {
        for (const rel of dObj.relatedEvidence) {
          const relObj = asRecord(rel);
          if (!relObj) continue;
          if (asRecord(relObj.resource)) extractResourceDetail(catalog, relObj.resource);
          if (Array.isArray(relObj.alerts)) {
            for (const alert of relObj.alerts) extractAlertRow(catalog, alert);
          }
        }
      }
      if (Array.isArray(dObj.relations)) {
        for (const rel of dObj.relations) {
          const relObj = asRecord(rel);
          if (!relObj) continue;
          if (asRecord(relObj.source)) registerResourceRef(catalog, relObj.source);
          if (asRecord(relObj.target)) registerResourceRef(catalog, relObj.target);
        }
      }
      const singleInstance = asRecord(dObj.instance);
      if (singleInstance) {
        registerResource(catalog, "instance", singleInstance.id, singleInstance.name, singleInstance.host);
      }
      const singleServer = asRecord(dObj.server);
      if (singleServer) {
        registerResource(
          catalog,
          "server",
          singleServer.id,
          singleServer.label ?? singleServer.name ?? singleServer.host,
          singleServer.host,
        );
      }
      const singleDevice = asRecord(dObj.networkDevice ?? dObj.network_device);
      if (singleDevice) {
        registerResource(
          catalog,
          "network_device",
          singleDevice.id,
          singleDevice.label ?? singleDevice.name ?? singleDevice.host,
          singleDevice.host,
        );
      }
      if (payloadSucceeded) {
        if (dObj.instanceId != null || dObj.instance_id != null) {
          registerResource(
            catalog,
            "instance",
            dObj.instanceId ?? dObj.instance_id,
            dObj.name ?? args?.name,
            dObj.host ?? args?.host,
          );
        }
        if (dObj.serverId != null || dObj.server_id != null) {
          registerResource(
            catalog,
            "server",
            dObj.serverId ?? dObj.server_id,
            dObj.label ?? dObj.name ?? args?.label ?? args?.name,
            dObj.host ?? args?.host,
          );
        }
        if (dObj.networkDeviceId != null || dObj.network_device_id != null) {
          registerResource(
            catalog,
            "network_device",
            dObj.networkDeviceId ?? dObj.network_device_id,
            dObj.label ?? dObj.name ?? args?.label ?? args?.name,
            dObj.host ?? args?.host,
          );
        }
      }
    }

    if (payloadSucceeded) {
      if (details) {
        if (details.instance_id != null) registerResource(catalog, "instance", details.instance_id);
        if (details.server_id != null) registerResource(catalog, "server", details.server_id);
        if (details.network_device_id != null) {
          registerResource(catalog, "network_device", details.network_device_id);
        }
      }
      if (artifacts) {
        if (artifacts.instanceId != null) {
          registerResource(catalog, "instance", artifacts.instanceId, args?.name, args?.host);
        }
        if (artifacts.serverId != null) {
          registerResource(
            catalog,
            "server",
            artifacts.serverId,
            args?.label ?? args?.name,
            args?.host,
          );
        }
        if (artifacts.networkDeviceId != null) {
          registerResource(
            catalog,
            "network_device",
            artifacts.networkDeviceId,
            args?.label ?? args?.name,
            args?.host,
          );
        }
      }
      if (args && SINGLE_RESOURCE_ARG_VERIFY_TOOLS.has(normalizedName)) {
        extractFromVerifiedArgs(catalog, normalizedName, args);
      }
    }
    return;
  }

  // Fallback when preview text was truncated mid-JSON (never verify raw args without a parsed success payload).
  if (rawOutput) {
    extractFromTruncatedPreview(catalog, normalizedName, rawOutput);
  }
}

function inspectRawMessage(catalog: VerifiedResourceCatalog, rawMessage: unknown): void {
  const msg = asRecord(rawMessage);
  if (!msg) return;

  // 1. Canonical messageParts (supports both persisted history and live projection).
  if (msg.messageParts) {
    try {
      const doc = readMessageParts(msg.messageParts);
      for (const part of doc.parts) {
        if (part.status === "discarded") continue;
        if (part.type === "tool_call") {
          const phase = part.tool?.phase;
          const outcome = part.tool?.outcome;
          if ((phase !== "settled" && phase !== "persisted") || outcome !== "ok") continue;
          const toolName = part.tool?.name ?? part.call.function.name ?? "";
          const args =
            asRecord(part.tool?.args) ?? parseJsonObject(part.call.function.arguments);
          const previewText = part.tool?.preview?.text;
          if (previewText) {
            extractFromToolPayload(catalog, toolName, previewText, args, true);
          }
        } else if (part.type === "tool_result") {
          if (part.status !== "completed" || !part.name?.trim()) continue;
          const text =
            typeof part.content === "string"
              ? part.content
              : part.content !== undefined
                ? JSON.stringify(part.content)
                : undefined;
          extractFromToolPayload(catalog, part.name, text, null, false);
        }
      }
      return;
    } catch {
      /* Fall through to legacy content inspection */
    }
  }

  // 2. Legacy toolResult / tool_result / tool role messages.
  const role = typeof msg.role === "string" ? msg.role : "";
  const rawContent = msg.content;
  if (role === "toolResult" || role === "tool_result" || role === "tool") {
    let text = "";
    if (typeof rawContent === "string") {
      text = rawContent;
    } else if (Array.isArray(rawContent)) {
      text = rawContent
        .map((c) => {
          const block = asRecord(c);
          return typeof block?.text === "string" ? block.text : "";
        })
        .join("\n");
    }
    const toolName =
      cleanText(msg.toolName) ?? cleanText(msg.tool_name) ?? cleanText(msg.name) ?? "";
    const isError = Boolean(msg.isError ?? msg.is_error);
    if (!isError && text) {
      extractFromToolPayload(catalog, toolName, text, null, false, true);
    }
    return;
  }

  // 3. Normalized assistant content blocks (toolcall + toolresult pairs).
  if (Array.isArray(rawContent)) {
    const callArgsById = new Map<string, { name: string; args: Record<string, unknown> | null }>();
    for (const blockValue of rawContent) {
      const block = asRecord(blockValue);
      if (!block) continue;
      const bType = typeof block.type === "string" ? block.type.toLowerCase() : "";
      if (bType === "toolcall" || bType === "tool_call" || bType === "tool_use") {
        const id = cleanText(block.id ?? block.toolCallId ?? block.tool_call_id);
        const name = cleanText(block.name) ?? "";
        const args = parseJsonObject(block.arguments ?? block.args ?? block.input);
        if (id) callArgsById.set(id, { name, args });
      }
    }
    for (const blockValue of rawContent) {
      const block = asRecord(blockValue);
      if (!block) continue;
      const bType = typeof block.type === "string" ? block.type.toLowerCase() : "";
      if (bType === "toolresult" || bType === "tool_result") {
        if (block.isError === true || block.is_error === true) continue;
        const id = cleanText(block.toolCallId ?? block.tool_call_id ?? block.id);
        const paired = id ? callArgsById.get(id) : undefined;
        const name = cleanText(block.name) ?? paired?.name ?? "";
        const text =
          typeof block.text === "string"
            ? block.text
            : typeof block.content === "string"
              ? block.content
              : undefined;
        extractFromToolPayload(catalog, name, text, paired?.args ?? null, false);
      }
    }
  }
}

/**
 * Collect verified managed-object and alert identities from all tool outputs across the session.
 * Passing `rawMessages` in addition to windowed `chatItems` ensures earlier-turn tool discoveries
 * remain resolvable even when older turns are outside the rendered pagination window.
 */
export function collectVerifiedResources(
  chatItems: Array<ChatItem | MessageGroup>,
  rawMessages?: readonly unknown[],
): VerifiedResourceCatalog {
  const catalog = createEmptyCatalog();

  if (rawMessages) {
    for (const msg of rawMessages) {
      inspectRawMessage(catalog, msg);
    }
  }

  for (const item of chatItems) {
    if (item.kind !== "group") continue;
    for (const entry of item.messages) {
      inspectRawMessage(catalog, entry.message);
    }
  }

  return catalog;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractVisibleAssistantText(group: MessageGroup): string {
  const parts: string[] = [];
  for (const entry of group.messages) {
    const msg = asRecord(entry.message);
    if (!msg) continue;
    const role = typeof msg.role === "string" ? msg.role.toLowerCase() : "";
    if (role !== "assistant") continue;
    const normalized = normalizeMessage(entry.message);
    const joined = prepareAssistantMarkdown(joinMessageText(normalized.content)).trim();
    if (joined) parts.push(joined);
  }
  return parts.join("\n");
}

// Type-scoped explicit ID patterns (avoid matching quantities like "实例 4 个", units like "服务器 24h", or decimals).
const ID_TAIL =
  String.raw`(?:\s*(?:[#:：]|ID\s*[=：:]?|\(\s*(?:id|ID)\s*[=：:]\s*|（\s*(?:id|ID)\s*[=：:]\s*))?\s*(\d+)(?![\d.A-Za-z]|\s*[个台条项次秒分时天周月年%])`;

const EXPLICIT_ID_PATTERNS: ReadonlyArray<{ kind: ChatResourceKind; regex: RegExp }> = [
  {
    kind: "instance",
    regex: new RegExp(
      String.raw`(?:数据库|MySQL|PostgreSQL|PG|Oracle|达梦|Dameng|MongoDB|Redis|Elasticsearch|ES)?\s*实例${ID_TAIL}`,
      "gi",
    ),
  },
  {
    kind: "instance",
    regex: /\b(?:instance_id|instanceId)\s*[=：:]\s*(\d+)(?![\d.])/gi,
  },
  {
    kind: "server",
    regex: new RegExp(String.raw`(?:服务器|主机|宿主机|节点|Server)${ID_TAIL}`, "gi"),
  },
  {
    kind: "server",
    regex: /\b(?:server_id|serverId)\s*[=：:]\s*(\d+)(?![\d.])/gi,
  },
  {
    kind: "network_device",
    regex: new RegExp(
      String.raw`(?:网络设备|交换机|路由器|防火墙|网元|设备|Switch|Router)${ID_TAIL}`,
      "gi",
    ),
  },
  {
    kind: "network_device",
    regex: /\b(?:network_device_id|networkDeviceId|device_id|deviceId)\s*[=：:]\s*(\d+)(?![\d.])/gi,
  },
  {
    kind: "alert",
    regex: new RegExp(String.raw`(?:告警|Alert)${ID_TAIL}`, "gi"),
  },
  {
    kind: "alert",
    regex: /\b(?:alert_id|alertId)\s*[=：:]\s*(\d+)(?![\d.])/gi,
  },
];

function isGenericResourceName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (lower.length < 2) return true;
  if (GENERIC_RESOURCE_NAMES.has(lower)) return true;
  if (/^\d+$/.test(lower)) return true;
  return false;
}

function findNameMatchIndex(text: string, resource: VerifiedResource): number {
  const name = resource.name?.trim();
  if (!name || name.length < 2) return -1;

  const escapedName = escapeRegExp(name);
  const asciiStart = /^[A-Za-z0-9]/.test(name);
  const asciiEnd = /[A-Za-z0-9]$/.test(name);
  const namePattern = `${asciiStart ? "(?<![A-Za-z0-9_-])" : ""}${escapedName}${asciiEnd ? "(?![A-Za-z0-9_-])" : ""}`;

  // Generic names (e.g. "交换机") require an adjacent ID or verified host IP to prevent false positives.
  if (isGenericResourceName(name)) {
    const idStr = String(resource.id);
    const pairedAfter = new RegExp(
      `${namePattern}\\s*[\\(（]?\\s*(?:#|id\\s*[=：:]\\s*)?${idStr}(?![\\d.])`,
      "i",
    );
    const mAfter = pairedAfter.exec(text);
    if (mAfter) return mAfter.index;

    const pairedBefore = new RegExp(
      `(?:#|id\\s*[=：:]\\s*)${idStr}(?![\\d.])[^。\\n]{0,32}${namePattern}`,
      "i",
    );
    const mBefore = pairedBefore.exec(text);
    if (mBefore) return mBefore.index;

    if (resource.host && resource.host !== "localhost" && resource.host !== "127.0.0.1") {
      const hostIdx = text.indexOf(resource.host);
      if (hostIdx !== -1 && new RegExp(namePattern, "i").test(text)) {
        return hostIdx;
      }
    }
    return -1;
  }

  const m = new RegExp(namePattern, "i").exec(text);
  return m ? m.index : -1;
}

/**
 * Match visible assistant reply prose against the session's verified resource catalog.
 * Returns deduplicated links ordered by first appearance in the reply.
 */
export function matchReferencedResources(
  group: MessageGroup,
  catalog: VerifiedResourceCatalog,
): VerifiedResource[] {
  if (
    catalog.instances.size === 0 &&
    catalog.servers.size === 0 &&
    catalog.networkDevices.size === 0 &&
    catalog.alerts.size === 0
  ) {
    return [];
  }

  const text = extractVisibleAssistantText(group);
  if (!text) return [];

  const matched = new Map<string, { resource: VerifiedResource; firstIndex: number }>();
  const recordMatch = (resource: VerifiedResource, index: number) => {
    const key = `${resource.kind}:${resource.id}`;
    const existing = matched.get(key);
    if (!existing || index < existing.firstIndex) {
      matched.set(key, { resource, firstIndex: index });
    }
  };

  // 1. Explicit type-scoped ID patterns (e.g., "MySQL 实例 (id=1)", "服务器 #6", "告警 #12").
  for (const { kind, regex } of EXPLICIT_ID_PATTERNS) {
    const map = mapForKind(catalog, kind);
    if (map.size === 0) continue;
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const id = Number.parseInt(m[1], 10);
      const verified = map.get(id);
      if (verified) {
        recordMatch(verified, m.index);
      }
    }
  }

  // 2. Verified resource name matching for managed objects (instances, servers, network devices).
  for (const map of [catalog.instances, catalog.servers, catalog.networkDevices]) {
    for (const resource of map.values()) {
      const idx = findNameMatchIndex(text, resource);
      if (idx !== -1) {
        recordMatch(resource, idx);
      }
    }
  }

  return [...matched.values()]
    .sort((a, b) => a.firstIndex - b.firstIndex)
    .slice(0, MAX_LINKS_PER_GROUP)
    .map((entry) => entry.resource);
}

export function buildResourceNavigateDetail(resource: VerifiedResource): Record<string, unknown> {
  switch (resource.kind) {
    case "instance":
      return { tab: "instance-detail", id: resource.id };
    case "server":
      return { tab: "server-detail", serverId: resource.id };
    case "network_device":
      return { tab: "network-device-detail", networkDeviceId: resource.id };
    case "alert":
      return { tab: "alerts", alertId: resource.id };
  }
}

function resourceKindMeta(kind: ChatResourceKind): {
  typeLabel: string;
  icon: TemplateResult;
} {
  switch (kind) {
    case "instance":
      return { typeLabel: "数据库实例", icon: icons["dsh-database"] };
    case "server":
      return { typeLabel: "服务器", icon: icons["dsh-server"] };
    case "network_device":
      return { typeLabel: "网络设备", icon: icons["dsh-network"] };
    case "alert":
      return { typeLabel: "告警", icon: icons["dsh-alert"] };
  }
}

function resourceDisplayLabel(resource: VerifiedResource): {
  primary: string;
  idBadge: string;
  title: string;
  ariaLabel: string;
} {
  const { typeLabel } = resourceKindMeta(resource.kind);
  const idBadge = `#${resource.id}`;
  if (resource.kind === "alert") {
    const detail = resource.name ? `：${resource.name}` : "";
    return {
      primary: "告警",
      idBadge,
      title: `查看告警 ${idBadge}${detail}`,
      ariaLabel: `查看告警 ${idBadge}`,
    };
  }
  const hasName = Boolean(resource.name && !isPlaceholderName(resource.name));
  const primary = hasName ? resource.name! : typeLabel;
  return {
    primary,
    idBadge,
    title: hasName ? `查看${typeLabel}详情：${resource.name} (${idBadge})` : `查看${typeLabel}详情 (${idBadge})`,
    ariaLabel: hasName ? `查看${typeLabel} ${resource.name} ${idBadge}` : `查看${typeLabel} ${idBadge}`,
  };
}

export function renderResourceLinks(
  links: readonly VerifiedResource[] | undefined,
): TemplateResult | typeof nothing {
  if (!links || links.length === 0) return nothing;
  return html`
    <div class="chat-link-row" role="group" aria-label="关联纳管对象">
      ${links.map((resource) => {
        const { icon } = resourceKindMeta(resource.kind);
        const { primary, idBadge, title, ariaLabel } = resourceDisplayLabel(resource);
        return html`
          <button
            type="button"
            class="chat-link-btn"
            data-resource-kind=${resource.kind}
            data-resource-id=${String(resource.id)}
            title=${title}
            aria-label=${ariaLabel}
            @click=${() => {
              window.dispatchEvent(
                new CustomEvent("slide-navigate", {
                  detail: buildResourceNavigateDetail(resource),
                }),
              );
            }}
          >
            <span class="chat-link-btn__icon" aria-hidden="true">${icon}</span>
            <span class="chat-link-btn__name">${primary}</span>
            <span class="chat-link-btn__id">${idBadge}</span>
            <span class="chat-link-btn__arrow" aria-hidden="true">${icons["dsh-arrow-up-right"]}</span>
          </button>
        `;
      })}
    </div>
  `;
}
