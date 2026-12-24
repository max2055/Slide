import { html, nothing, type TemplateResult } from "lit";
import { icons } from "../../../icons.js";
import { prepareAssistantMarkdown } from "../../src/shared/text/reasoning-tags.ts";
import { readMessageParts } from "../../../../../packages/agent-core/src/message-parts.ts";
import type { ChatItem, MessageGroup } from "../types/chat-types.ts";
import { joinMessageText, normalizeMessage } from "./message-normalizer.ts";

export type ChatResourceKind = "instance" | "server" | "network_device" | "alert";
export interface VerifiedResource { kind: ChatResourceKind; id: number; name?: string; host?: string; }
export interface VerifiedResourceCatalog { instances: Map<number, VerifiedResource>; servers: Map<number, VerifiedResource>; networkDevices: Map<number, VerifiedResource>; alerts: Map<number, VerifiedResource>; }

const MAX_LINKS_PER_GROUP = 12;
const FALLBACK_NAME_RE = /^(?:instance|server|network[-_]?device|alert)[-_ ]?\d+$/i;
const GENERIC_RESOURCE_NAMES = new Set([
  "实例", "数据库", "数据库实例", "服务器", "主机", "宿主机", "节点", "设备", "网络设备", "交换机", "路由器", "防火墙", "网元", "告警",
  "instance", "database", "db", "mysql", "postgresql", "postgres", "pg", "oracle", "dameng", "server", "host", "linux", "node", "switch", "router", "firewall", "device", "network_device", "alert",
]);
const SINGLE_RESOURCE_ARG_VERIFY_TOOLS = new Set([
  "get_instance_summary", "get_instance_connection", "test_connection", "slide_test_connection", "slide_update_db_config", "update_db_config",
  "get_server_metrics", "get_server_alerts", "analyze_server_health", "get_server_diagnostics", "get_resource_observations", "get_resource_relations",
  "diagnose_resource", "query_metrics", "slide_add_network_device", "oracle_ash_report", "slide_oracle_ash_report", "oracle_awr_report", "slide_oracle_awr_report", "oracle_tablespace_detail", "slide_oracle_tablespace_detail",
]);
const AUTHORITATIVE_RESOURCE_TOOLS = new Set([
  ...SINGLE_RESOURCE_ARG_VERIFY_TOOLS, "list_database_instances", "add_database", "slide_add_database", "add_database_batch",
  "slide_add_database_batch", "list_server_instances", "list_resources", "list_network_devices", "list_active_alerts",
]);
const TRUNCATED_RESOURCE_DETAIL_TOOLS = new Set(["list_resources", "diagnose_resource", "get_resource_observations", "get_resource_relations"]);

const asRecord = (v: unknown): Record<string, unknown> | null => v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const cleanText = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim() : undefined;
const isPlaceholderName = (name: string) => FALLBACK_NAME_RE.test(name);
const parseResourceKind = (v: unknown): ChatResourceKind | null => v === "instance" || v === "server" || v === "network_device" ? v : null;
const mapForKind = (c: VerifiedResourceCatalog, k: ChatResourceKind) => k === "instance" ? c.instances : k === "server" ? c.servers : k === "network_device" ? c.networkDevices : c.alerts;

function positiveInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) { const n = Number.parseInt(v.trim(), 10); return Number.isSafeInteger(n) && n > 0 ? n : null; }
  return null;
}

function parseJsonObject(v: unknown): Record<string, unknown> | null {
  if (asRecord(v)) return v as Record<string, unknown>;
  if (typeof v !== "string" || !v.trim().startsWith("{")) return null;
  try { return asRecord(JSON.parse(v.trim())); } catch { return null; }
}

function registerResource(catalog: VerifiedResourceCatalog, kind: ChatResourceKind, rawId: unknown, rawName?: unknown, rawHost?: unknown): void {
  const id = positiveInt(rawId);
  if (id === null) return;
  const name = cleanText(rawName), host = cleanText(rawHost), target = mapForKind(catalog, kind), existing = target.get(id);
  if (!existing) { target.set(id, { kind, id, ...(name ? { name } : {}), ...(host ? { host } : {}) }); return; }
  if (name && (!existing.name || (isPlaceholderName(existing.name) && !isPlaceholderName(name)))) existing.name = name;
  if (host && !existing.host) existing.host = host;
}

function registerResourceRef(catalog: VerifiedResourceCatalog, refValue: unknown, name?: unknown, host?: unknown): void {
  const ref = asRecord(refValue), kind = ref ? parseResourceKind(ref.type) : null;
  if (kind) registerResource(catalog, kind, ref!.id, name, host);
}

function extractResourceDetail(catalog: VerifiedResourceCatalog, itemValue: unknown): void {
  const item = asRecord(itemValue);
  if (!item) return;
  const name = cleanText(item.label) ?? cleanText(item.name), host = cleanText(asRecord(item.attributes)?.host) ?? cleanText(item.host);
  if (asRecord(item.resource)) { registerResourceRef(catalog, item.resource, name, host); return; }
  const directKind = parseResourceKind(item.type);
  if (directKind) registerResource(catalog, directKind, item.id, name, host);
}

function extractAlertRow(catalog: VerifiedResourceCatalog, alertValue: unknown): void {
  const a = asRecord(alertValue);
  if (!a) return;
  registerResource(catalog, "alert", a.id, a.title);
  if (a.instance_id != null || a.instanceId != null) registerResource(catalog, "instance", a.instance_id ?? a.instanceId, a.instance_name ?? a.instanceName);
  if (a.server_id != null || a.serverId != null) registerResource(catalog, "server", a.server_id ?? a.serverId, a.server_name ?? a.serverName ?? a.server_label);
  if (a.network_device_id != null || a.networkDeviceId != null) registerResource(catalog, "network_device", a.network_device_id ?? a.networkDeviceId, a.network_device_name ?? a.networkDeviceName);
}

function registerTypedRow(catalog: VerifiedResourceCatalog, kind: ChatResourceKind, rowValue: unknown): void {
  const row = asRecord(rowValue);
  if (!row || (kind === "instance" && !cleanText(row.name) && positiveInt(row.id) === null)) return;
  registerResource(catalog, kind, row.id, kind === "instance" ? row.name : (row.label ?? row.name ?? row.host), row.host);
}

function registerIdFields(catalog: VerifiedResourceCatalog, obj: Record<string, unknown>, args?: Record<string, unknown> | null): void {
  const nameFallback = obj.label ?? obj.name ?? args?.label ?? args?.name, hostFallback = obj.host ?? args?.host;
  if (obj.instanceId != null || obj.instance_id != null) registerResource(catalog, "instance", obj.instanceId ?? obj.instance_id, obj.name ?? args?.name, hostFallback);
  if (obj.serverId != null || obj.server_id != null) registerResource(catalog, "server", obj.serverId ?? obj.server_id, nameFallback, hostFallback);
  if (obj.networkDeviceId != null || obj.network_device_id != null) registerResource(catalog, "network_device", obj.networkDeviceId ?? obj.network_device_id, nameFallback, hostFallback);
}

function extractFromVerifiedArgs(catalog: VerifiedResourceCatalog, toolName: string, args: Record<string, unknown>): void {
  const kind = parseResourceKind(args.resourceType ?? args.resource_type);
  if (kind) registerResource(catalog, kind, args.resourceId ?? args.resource_id);
  if (args.instance_id != null || args.instanceId != null) registerResource(catalog, "instance", args.instance_id ?? args.instanceId);
  if (args.serverId != null || args.server_id != null) registerResource(catalog, "server", args.serverId ?? args.server_id);
  if (args.networkDeviceId != null || args.network_device_id != null) registerResource(catalog, "network_device", args.networkDeviceId ?? args.network_device_id, args.label ?? args.name, args.host);
  if (toolName === "slide_add_network_device" && args.id != null) registerResource(catalog, "network_device", args.id, args.label ?? args.name, args.host);
}

function isFailedToolPayload(p: Record<string, unknown>): boolean {
  if (p.success === false || p.ok === false || p.error != null || p.errorCode != null || p.error_code != null) return true;
  const status = typeof p.status === "string" ? p.status.trim().toLowerCase() : "";
  return Boolean(status && status !== "success" && status !== "ok");
}

function extractFromTruncatedPreview(catalog: VerifiedResourceCatalog, toolName: string, rawText: string): void {
  if (!AUTHORITATIVE_RESOURCE_TOOLS.has(toolName) || !/^\{\s*"success"\s*:\s*true\b/.test(rawText) || /"(?:errorCode|error_code)"\s*:|"status"\s*:\s*"error"/.test(rawText)) return;
  let m: RegExpExecArray | null;
  if (TRUNCATED_RESOURCE_DETAIL_TOOLS.has(toolName)) {
    const re = /"resource"\s*:\s*\{\s*"type"\s*:\s*"(instance|server|network_device)"\s*,\s*"id"\s*:\s*(\d+)\s*\}\s*,\s*"label"\s*:\s*"([^"\\]*)"/g;
    while ((m = re.exec(rawText)) !== null) { const k = parseResourceKind(m[1]); if (k) registerResource(catalog, k, m[2], m[3]); }
  }
  if (toolName === "list_database_instances" || toolName === "get_instance_summary") {
    const re = /"id"\s*:\s*(\d+)\s*,\s*"name"\s*:\s*"([^"\\]*)"/g;
    while ((m = re.exec(rawText)) !== null) registerResource(catalog, "instance", m[1], m[2]);
  } else if (toolName === "list_server_instances") {
    const re = /"id"\s*:\s*(\d+)\s*,\s*"host"\s*:\s*"([^"\\]*)"[^}]*?"label"\s*:\s*"([^"\\]*)"/g;
    while ((m = re.exec(rawText)) !== null) registerResource(catalog, "server", m[1], m[3] || m[2], m[2]);
  }
}

function extractFromToolPayload(catalog: VerifiedResourceCatalog, toolName: string, rawOutput: string | undefined, args: Record<string, unknown> | null, succeeded: boolean, allowEmptyName = false): void {
  const name = toolName.trim().toLowerCase();
  if (!name ? !allowEmptyName : !AUTHORITATIVE_RESOURCE_TOOLS.has(name)) return;
  const parsed = rawOutput ? parseJsonObject(rawOutput) : null;
  if (!parsed) { if (rawOutput) extractFromTruncatedPreview(catalog, name, rawOutput); return; }
  if (isFailedToolPayload(parsed)) return;
  const payloadSucceeded = parsed.success === true || parsed.status === "success" || (succeeded && parsed.success !== false);
  const d = parsed.data !== undefined ? parsed.data : parsed, dObj = asRecord(d);
  if (Array.isArray(d)) {
    for (const item of d) {
      const row = asRecord(item);
      if (!row) continue;
      if (asRecord(row.resource)) extractResourceDetail(catalog, row);
      else if (name === "list_database_instances" || typeof row.db_type === "string") registerResource(catalog, "instance", row.id, row.name, row.host);
      else if (name === "list_server_instances" || typeof row.os_type === "string" || (typeof row.host === "string" && typeof row.label === "string" && row.vendor == null)) registerResource(catalog, "server", row.id, row.label ?? row.name ?? row.host, row.host);
      else if (name === "list_network_devices" || (typeof row.vendor === "string" && (row.snmp_port != null || row.ssh_port != null))) registerResource(catalog, "network_device", row.id, row.label ?? row.name ?? row.host, row.host);
      else if (name === "list_active_alerts" || name === "get_server_alerts") extractAlertRow(catalog, row);
    }
  } else if (dObj) {
    if (Array.isArray(dObj.instances)) dObj.instances.forEach(i => registerTypedRow(catalog, "instance", i));
    if (Array.isArray(dObj.servers)) dObj.servers.forEach(s => registerTypedRow(catalog, "server", s));
    const devices = dObj.networkDevices ?? dObj.network_devices ?? dObj.devices;
    if (Array.isArray(devices)) devices.forEach(dev => registerTypedRow(catalog, "network_device", dev));
    if (Array.isArray(dObj.alerts)) dObj.alerts.forEach(a => extractAlertRow(catalog, a));
    if (Array.isArray(dObj.items)) dObj.items.forEach(i => extractResourceDetail(catalog, i));
    if (asRecord(dObj.subject)) registerResourceRef(catalog, dObj.subject);
    if (asRecord(dObj.resource)) extractResourceDetail(catalog, dObj.resource);
    if (Array.isArray(dObj.relatedEvidence)) {
      for (const rel of dObj.relatedEvidence) {
        const relObj = asRecord(rel);
        if (!relObj) continue;
        if (asRecord(relObj.resource)) extractResourceDetail(catalog, relObj.resource);
        if (Array.isArray(relObj.alerts)) relObj.alerts.forEach(a => extractAlertRow(catalog, a));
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
    registerTypedRow(catalog, "instance", dObj.instance);
    registerTypedRow(catalog, "server", dObj.server);
    registerTypedRow(catalog, "network_device", dObj.networkDevice ?? dObj.network_device);
    if (payloadSucceeded) registerIdFields(catalog, dObj, args);
  }
  if (payloadSucceeded) {
    const details = asRecord(parsed.details), artifacts = asRecord(parsed.artifacts);
    if (details) registerIdFields(catalog, details);
    if (artifacts) registerIdFields(catalog, artifacts, args);
    if (args && SINGLE_RESOURCE_ARG_VERIFY_TOOLS.has(name)) extractFromVerifiedArgs(catalog, name, args);
  }
}

function inspectRawMessage(catalog: VerifiedResourceCatalog, rawMessage: unknown): void {
  const msg = asRecord(rawMessage);
  if (!msg) return;
  if (msg.messageParts) {
    try {
      for (const part of readMessageParts(msg.messageParts).parts) {
        if (part.status === "discarded") continue;
        if (part.type === "tool_call" && (part.tool?.phase === "settled" || part.tool?.phase === "persisted") && part.tool?.outcome === "ok" && part.tool?.preview?.text) {
          extractFromToolPayload(catalog, part.tool?.name ?? part.call.function.name ?? "", part.tool.preview.text, asRecord(part.tool?.args) ?? parseJsonObject(part.call.function.arguments), true);
        } else if (part.type === "tool_result" && part.status === "completed" && part.name?.trim()) {
          extractFromToolPayload(catalog, part.name, typeof part.content === "string" ? part.content : part.content !== undefined ? JSON.stringify(part.content) : undefined, null, false);
        }
      }
      return;
    } catch { /* fall through to legacy content inspection */ }
  }
  const role = typeof msg.role === "string" ? msg.role : "", rawContent = msg.content;
  if (role === "toolResult" || role === "tool_result" || role === "tool") {
    const text = typeof rawContent === "string" ? rawContent : Array.isArray(rawContent) ? rawContent.map(c => (typeof asRecord(c)?.text === "string" ? (asRecord(c)!.text as string) : "")).join("\n") : "";
    if (!Boolean(msg.isError ?? msg.is_error) && text) extractFromToolPayload(catalog, cleanText(msg.toolName) ?? cleanText(msg.tool_name) ?? cleanText(msg.name) ?? "", text, null, false, true);
    return;
  }
  if (!Array.isArray(rawContent)) return;
  const callArgsById = new Map<string, { name: string; args: Record<string, unknown> | null }>();
  for (const bv of rawContent) {
    const b = asRecord(bv), t = typeof b?.type === "string" ? b.type.toLowerCase() : "";
    if (b && (t === "toolcall" || t === "tool_call" || t === "tool_use")) {
      const id = cleanText(b.id ?? b.toolCallId ?? b.tool_call_id);
      if (id) callArgsById.set(id, { name: cleanText(b.name) ?? "", args: parseJsonObject(b.arguments ?? b.args ?? b.input) });
    }
  }
  for (const bv of rawContent) {
    const b = asRecord(bv), t = typeof b?.type === "string" ? b.type.toLowerCase() : "";
    if (!b || (t !== "toolresult" && t !== "tool_result") || b.isError === true || b.is_error === true) continue;
    const paired = callArgsById.get(cleanText(b.toolCallId ?? b.tool_call_id ?? b.id) ?? "");
    const text = typeof b.text === "string" ? b.text : typeof b.content === "string" ? b.content : undefined;
    extractFromToolPayload(catalog, cleanText(b.name) ?? paired?.name ?? "", text, paired?.args ?? null, false);
  }
}

export function collectVerifiedResources(chatItems: Array<ChatItem | MessageGroup>, rawMessages?: readonly unknown[]): VerifiedResourceCatalog {
  const catalog: VerifiedResourceCatalog = { instances: new Map(), servers: new Map(), networkDevices: new Map(), alerts: new Map() };
  rawMessages?.forEach(msg => inspectRawMessage(catalog, msg));
  for (const item of chatItems) if (item.kind === "group") item.messages.forEach(entry => inspectRawMessage(catalog, entry.message));
  return catalog;
}

const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ID_TAIL = String.raw`(?:\s*(?:[#:：]|ID\s*[=：:]?|\(\s*(?:id|ID)\s*[=：:]\s*|（\s*(?:id|ID)\s*[=：:]\s*))?\s*(\d+)(?![\d.A-Za-z]|\s*[个台条项次秒分时天周月年%])`;
const EXPLICIT_ID_PATTERNS: ReadonlyArray<{ kind: ChatResourceKind; regex: RegExp }> = [
  { kind: "instance", regex: new RegExp(String.raw`(?:数据库|MySQL|PostgreSQL|PG|Oracle|达梦|Dameng|MongoDB|Redis|Elasticsearch|ES)?\s*实例${ID_TAIL}`, "gi") },
  { kind: "instance", regex: /\b(?:instance_id|instanceId)\s*[=：:]\s*(\d+)(?![\d.])/gi },
  { kind: "server", regex: new RegExp(String.raw`(?:服务器|主机|宿主机|节点|Server)${ID_TAIL}`, "gi") },
  { kind: "server", regex: /\b(?:server_id|serverId)\s*[=：:]\s*(\d+)(?![\d.])/gi },
  { kind: "network_device", regex: new RegExp(String.raw`(?:网络设备|交换机|路由器|防火墙|网元|设备|Switch|Router)${ID_TAIL}`, "gi") },
  { kind: "network_device", regex: /\b(?:network_device_id|networkDeviceId|device_id|deviceId)\s*[=：:]\s*(\d+)(?![\d.])/gi },
  { kind: "alert", regex: new RegExp(String.raw`(?:告警|Alert)${ID_TAIL}`, "gi") },
  { kind: "alert", regex: /\b(?:alert_id|alertId)\s*[=：:]\s*(\d+)(?![\d.])/gi },
];

function findNameMatchIndex(text: string, resource: VerifiedResource): number {
  const name = resource.name?.trim();
  if (!name || name.length < 2) return -1;
  const pattern = `${/^[A-Za-z0-9]/.test(name) ? "(?<![A-Za-z0-9_-])" : ""}${escapeRegExp(name)}${/[A-Za-z0-9]$/.test(name) ? "(?![A-Za-z0-9_-])" : ""}`;
  const lower = name.toLowerCase();
  if (GENERIC_RESOURCE_NAMES.has(lower) || /^\d+$/.test(lower)) {
    const idStr = String(resource.id);
    const mAfter = new RegExp(`${pattern}\\s*[\\(（]?\\s*(?:#|id\\s*[=：:]\\s*)?${idStr}(?![\\d.])`, "i").exec(text);
    if (mAfter) return mAfter.index;
    const mBefore = new RegExp(`(?:#|id\\s*[=：:]\\s*)${idStr}(?![\\d.])[^。\\n]{0,32}${pattern}`, "i").exec(text);
    if (mBefore) return mBefore.index;
    if (resource.host && resource.host !== "localhost" && resource.host !== "127.0.0.1") {
      const hostIdx = text.indexOf(resource.host);
      if (hostIdx !== -1 && new RegExp(pattern, "i").test(text)) return hostIdx;
    }
    return -1;
  }
  return new RegExp(pattern, "i").exec(text)?.index ?? -1;
}

export function matchReferencedResources(group: MessageGroup, catalog: VerifiedResourceCatalog): VerifiedResource[] {
  if (!catalog.instances.size && !catalog.servers.size && !catalog.networkDevices.size && !catalog.alerts.size) return [];
  const text = group.messages.flatMap(e => {
    const msg = asRecord(e.message);
    if (!msg || typeof msg.role !== "string" || msg.role.toLowerCase() !== "assistant") return [];
    const joined = prepareAssistantMarkdown(joinMessageText(normalizeMessage(e.message).content)).trim();
    return joined ? [joined] : [];
  }).join("\n");
  if (!text) return [];
  const matched = new Map<string, { resource: VerifiedResource; firstIndex: number }>();
  const record = (resource: VerifiedResource, index: number) => {
    const key = `${resource.kind}:${resource.id}`, existing = matched.get(key);
    if (!existing || index < existing.firstIndex) matched.set(key, { resource, firstIndex: index });
  };
  for (const { kind, regex } of EXPLICIT_ID_PATTERNS) {
    const map = mapForKind(catalog, kind);
    if (!map.size) continue;
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) { const verified = map.get(Number.parseInt(m[1], 10)); if (verified) record(verified, m.index); }
  }
  for (const map of [catalog.instances, catalog.servers, catalog.networkDevices]) {
    for (const resource of map.values()) { const idx = findNameMatchIndex(text, resource); if (idx !== -1) record(resource, idx); }
  }
  return [...matched.values()].sort((a, b) => a.firstIndex - b.firstIndex).slice(0, MAX_LINKS_PER_GROUP).map(e => e.resource);
}

const RESOURCE_META: Record<ChatResourceKind, { typeLabel: string; iconKey: "dsh-database" | "dsh-server" | "dsh-network" | "dsh-alert"; tab: string; idField: string }> = {
  instance: { typeLabel: "数据库实例", iconKey: "dsh-database", tab: "instance-detail", idField: "id" },
  server: { typeLabel: "服务器", iconKey: "dsh-server", tab: "server-detail", idField: "serverId" },
  network_device: { typeLabel: "网络设备", iconKey: "dsh-network", tab: "network-device-detail", idField: "networkDeviceId" },
  alert: { typeLabel: "告警", iconKey: "dsh-alert", tab: "alerts", idField: "alertId" },
};

export function buildResourceNavigateDetail(resource: VerifiedResource): Record<string, unknown> {
  const meta = RESOURCE_META[resource.kind];
  return { tab: meta.tab, [meta.idField]: resource.id };
}

export function renderResourceLinks(links: readonly VerifiedResource[] | undefined): TemplateResult | typeof nothing {
  if (!links?.length) return nothing;
  return html`<div class="chat-link-row" role="group" aria-label="关联纳管对象">${links.map(r => {
    const meta = RESOURCE_META[r.kind], idBadge = `#${r.id}`, hasName = Boolean(r.name && !isPlaceholderName(r.name));
    const primary = r.kind === "alert" ? "告警" : hasName ? r.name! : meta.typeLabel;
    const title = r.kind === "alert" ? `查看告警 ${idBadge}${r.name ? `：${r.name}` : ""}` : hasName ? `查看${meta.typeLabel}详情：${r.name} (${idBadge})` : `查看${meta.typeLabel}详情 (${idBadge})`;
    const ariaLabel = r.kind === "alert" ? `查看告警 ${idBadge}` : hasName ? `查看${meta.typeLabel} ${r.name} ${idBadge}` : `查看${meta.typeLabel} ${idBadge}`;
    return html`<button type="button" class="chat-link-btn" data-resource-kind=${r.kind} data-resource-id=${String(r.id)} title=${title} aria-label=${ariaLabel}
      @click=${() => window.dispatchEvent(new CustomEvent("slide-navigate", { detail: buildResourceNavigateDetail(r) }))}>
      <span class="chat-link-btn__icon" aria-hidden="true">${icons[meta.iconKey]}</span>
      <span class="chat-link-btn__name">${primary}</span>
      <span class="chat-link-btn__id">${idBadge}</span>
      <span class="chat-link-btn__arrow" aria-hidden="true">${icons["dsh-arrow-up-right"]}</span>
    </button>`;
  })}</div>`;
}
