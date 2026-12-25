import { actorContextService } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { HuaweiAdapter, type HuaweiInterfaceCollection, type HuaweiMetricObservation, type HuaweiProbeResult } from '../network-devices/huawei-adapter.js';
import { toSnmpConfig } from '../network-devices/network-device-collector.js';
import { networkDeviceDatabaseService, type NetworkDeviceCredentials } from '../network-devices/network-device-database-service.js';
import { SnmpClient } from '../network-devices/snmp-client.js';
import type { SnmpConfig } from '../network-devices/snmp-types.js';
import { withTimeout } from '../promise-timeout.js';
import type { NetworkDevicePublicDto } from '../resources/network-device-types.js';
import type { ObservationQuality } from '../resources/types.js';
import { authorizeNetworkDeviceTarget } from '../security/network-device-target-policy.js';
import { rejectPlaintextCredentialArgs } from '../tools/credential-guard.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';
import { raceWithAbort } from './activity-tool-runtime.js';

const denied = { success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此网络设备' };
const ALLOWED_ARGS = new Set(['networkDeviceId', 'include_healthy_interfaces']);
const DEFAULT_PER_CALL_TIMEOUT_MS = 2_000, DEFAULT_TOTAL_DEADLINE_MS = 8_000, MIN_SNMP_TIMEOUT_MS = 250, MAX_INTERFACES = 40;

export interface NetworkDeviceSystemMetricRow { metric_id: string; value: number | null; quality: ObservationQuality; reason?: string; }
export interface NetworkDeviceInterfaceSummary {
  total: number; oper_up: number; oper_down: number; admin_down: number; testing: number; unknown: number;
  interfaces_with_errors_or_discards: number; healthy_interfaces_omitted: number; counter_semantics: 'cumulative_snapshot_not_rate';
}
export interface NetworkDeviceInterfaceRow {
  if_index: number; name: string; alias: string | null; speed_bps: number | null;
  admin_status: 'up' | 'down' | 'testing' | 'unknown'; oper_status: 'up' | 'down' | 'testing' | 'unknown';
  in_octets: number | null; out_octets: number | null; in_errors: number | null; out_errors: number | null;
  in_discards: number | null; out_discards: number | null;
}
export interface NetworkDeviceReadonlyStoreLike {
  getDeviceById(id: number): Promise<NetworkDevicePublicDto | null>; getCredentials(id: number): Promise<NetworkDeviceCredentials | null>;
}
export interface NetworkDeviceSnmpAdapterLike {
  probe(config: SnmpConfig): Promise<HuaweiProbeResult>;
  collectSystemMetrics(config: SnmpConfig, firmware?: string, metricIds?: readonly string[]): Promise<HuaweiMetricObservation[]>;
  collectInterfaces(config: SnmpConfig, metricIds?: readonly string[]): Promise<HuaweiInterfaceCollection>;
}
export interface NetworkDeviceStatusToolDependencies {
  deviceStore?: NetworkDeviceReadonlyStoreLike; createAdapter?: () => NetworkDeviceSnmpAdapterLike;
  authorizeTarget?: typeof authorizeNetworkDeviceTarget; perCallTimeoutMs?: number; totalDeadlineMs?: number; now?: () => number;
}

function stableSnmpError(error: unknown): string {
  if (error && typeof error === 'object') {
    const { code, reasonCode } = error as { code?: unknown; reasonCode?: unknown };
    if (typeof code === 'string' && /^SNMP_[A-Z0-9_]{2,48}$/.test(code)) return code;
    if (reasonCode === 'SNMP_TARGET_POLICY_NOT_CONFIGURED') return reasonCode;
    if (typeof reasonCode === 'string' && /^SNMP_TARGET_[A-Z0-9_]+$/.test(reasonCode)) return 'SNMP_TARGET_DENIED';
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /^SNMP_[A-Z0-9_]{2,48}$/.test(msg.trim()) ? msg.trim()
    : /timeout|timed out/i.test(msg) ? 'SNMP_TIMEOUT' : /abort/i.test(msg) ? 'INVESTIGATION_ABORTED'
      : /auth|usm|security/i.test(msg) ? 'SNMP_AUTH_FAILED' : 'SNMP_RESPONSE_INVALID';
}

const deviceIdentityUnchanged = (a: NetworkDevicePublicDto, b: NetworkDevicePublicDto | null) => Boolean(
  b && b.host === a.host && b.snmp_port === a.snmp_port && b.vendor === a.vendor
  && (b.model ?? null) === (a.model ?? null) && (b.os_version ?? null) === (a.os_version ?? null)
  && b.hasSnmpCredential === a.hasSnmpCredential && (b.snmpVersion ?? null) === (a.snmpVersion ?? null),
);
const finiteCounter = (v: number | undefined): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const errorDropSum = (r: NetworkDeviceInterfaceRow) => (r.in_errors ?? 0) + (r.out_errors ?? 0) + (r.in_discards ?? 0) + (r.out_discards ?? 0);
const ifacePriority = (r: NetworkDeviceInterfaceRow) => r.admin_status !== 'down' && r.oper_status === 'down' ? 0
  : r.admin_status !== 'down' && (r.oper_status === 'unknown' || r.oper_status === 'testing') ? 1
    : errorDropSum(r) > 0 ? 2 : r.admin_status === 'down' ? 3 : 4;

const COUNTER_MAP: Record<string, keyof Pick<NetworkDeviceInterfaceRow, 'in_octets' | 'out_octets' | 'in_errors' | 'out_errors' | 'in_discards' | 'out_discards'>> = {
  'interface_in_bps:in': 'in_octets', 'interface_out_bps:out': 'out_octets',
  'interface_error_rate:in': 'in_errors', 'interface_error_rate:out': 'out_errors',
  'interface_drop_rate:in': 'in_discards', 'interface_drop_rate:out': 'out_discards',
};

export function summarizeNetworkInterfaces(collection: HuaweiInterfaceCollection, includeHealthy = false): {
  summary: NetworkDeviceInterfaceSummary; interfaces: NetworkDeviceInterfaceRow[]; truncated: boolean;
} {
  const counters = new Map<number, Pick<NetworkDeviceInterfaceRow, 'in_octets' | 'out_octets' | 'in_errors' | 'out_errors' | 'in_discards' | 'out_discards'>>();
  for (const obs of collection.observations) {
    const rawIdx = obs.dimensions?.if_index, ifIndex = rawIdx && /^\d+$/.test(rawIdx) ? Number(rawIdx) : Number.NaN;
    const field = COUNTER_MAP[`${obs.metricId}:${obs.dimensions?.direction}`];
    if (!Number.isSafeInteger(ifIndex) || ifIndex < 1 || !field) continue;
    const entry = counters.get(ifIndex) ?? { in_octets: null, out_octets: null, in_errors: null, out_errors: null, in_discards: null, out_discards: null };
    entry[field] = finiteCounter(obs.rawValue);
    counters.set(ifIndex, entry);
  }
  let oper_up = 0, oper_down = 0, admin_down = 0, testing = 0, unknown = 0, withErr = 0;
  const allRows: NetworkDeviceInterfaceRow[] = collection.interfaces.map(iface => {
    const c = counters.get(iface.ifIndex);
    const row: NetworkDeviceInterfaceRow = {
      if_index: iface.ifIndex, name: sanitizeDiagnosticText(iface.name, 64) ?? `if-${iface.ifIndex}`, alias: sanitizeDiagnosticText(iface.alias, 80),
      speed_bps: finiteCounter(iface.speedBps ?? undefined), admin_status: iface.adminStatus, oper_status: iface.operStatus,
      in_octets: c?.in_octets ?? null, out_octets: c?.out_octets ?? null, in_errors: c?.in_errors ?? null,
      out_errors: c?.out_errors ?? null, in_discards: c?.in_discards ?? null, out_discards: c?.out_discards ?? null,
    };
    if (row.admin_status === 'down') admin_down++;
    else if (row.oper_status === 'up') oper_up++;
    else if (row.oper_status === 'down') oper_down++;
    else if (row.oper_status === 'testing') testing++;
    else unknown++;
    if (errorDropSum(row) > 0) withErr++;
    return row;
  }).sort((a, b) => ifacePriority(a) - ifacePriority(b) || errorDropSum(b) - errorDropSum(a) || a.if_index - b.if_index || a.name.localeCompare(b.name));

  const healthyCount = allRows.filter(r => ifacePriority(r) === 4).length;
  const filtered = includeHealthy ? allRows : allRows.filter(r => ifacePriority(r) < 4);
  const selected = filtered.slice(0, MAX_INTERFACES);
  return {
    summary: {
      total: allRows.length, oper_up, oper_down, admin_down, testing, unknown, interfaces_with_errors_or_discards: withErr,
      healthy_interfaces_omitted: Math.max(0, healthyCount - selected.filter(r => ifacePriority(r) === 4).length),
      counter_semantics: 'cumulative_snapshot_not_rate',
    },
    interfaces: selected, truncated: filtered.length > MAX_INTERFACES,
  };
}

export function createReadNetworkDeviceStatusTool(deps: NetworkDeviceStatusToolDependencies = {}): AnyAgentTool {
  const deviceStore = deps.deviceStore ?? networkDeviceDatabaseService, createAdapter = deps.createAdapter ?? (() => new HuaweiAdapter(new SnmpClient()));
  const authorizeTarget = deps.authorizeTarget ?? authorizeNetworkDeviceTarget, now = deps.now ?? Date.now;
  const perCallTimeoutMs = Math.max(MIN_SNMP_TIMEOUT_MS, Math.min(30_000, Math.floor(deps.perCallTimeoutMs ?? DEFAULT_PER_CALL_TIMEOUT_MS)));
  const totalDeadlineMs = Math.max(MIN_SNMP_TIMEOUT_MS * 2, Math.floor(deps.totalDeadlineMs ?? DEFAULT_TOTAL_DEADLINE_MS));

  return {
    name: 'read_network_device_status',
    description: '在正式运维调查中对已纳管网络设备执行纯只读 SNMP 现场状态快照（sysUpTime/sysName/sysDescr、标准 MIB 系统指标及 IF-MIB 接口状态与累计错包/丢包 Top 列表）。不写库、不触发 SSH CLI；缺失厂商私有 OID 时显式标注 mib_unsupported；需具备 network_devices:manage 权限。',
    group: 'network_ops',
    parameters: {
      type: 'object',
      properties: {
        networkDeviceId: { type: 'integer', minimum: 1, description: 'Slide 已纳管网络设备 ID' },
        include_healthy_interfaces: { type: 'boolean', description: '是否一并返回正常 up 且无错包/丢包的接口（默认 false，仅优先返回异常/降级/有错包接口并附全量汇总）' },
      },
      required: ['networkDeviceId'],
    },
    readOnly: true,
    async handler(args, context) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return denied;
      const violation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: false, message: '禁止向网络设备现场调查工具传递凭据或敏感参数' });
      if (violation) return violation;
      if (Object.keys(args).some(k => !ALLOWED_ARGS.has(k)) || (args.include_healthy_interfaces !== undefined && typeof args.include_healthy_interfaces !== 'boolean')) return denied;
      const deviceId = args.networkDeviceId, includeHealthy = args.include_healthy_interfaces === true, actor = context?.actor;
      if (!context?.sessionId || !context.investigationId || context.policyDecision?.allow !== true || !actor || actor.principalKind === 'service'
        || typeof deviceId !== 'number' || !Number.isSafeInteger(deviceId) || deviceId <= 0 || !actor.resourceBoundary?.networkDeviceIds.includes(deviceId)) return denied;
      const permitted = (cur: typeof actor) => cur.principalKind !== 'service' && hasPermission(new Set(cur.permissions), 'network_devices:manage')
        && (!cur.resourceBoundary || cur.resourceBoundary.networkDeviceIds.includes(deviceId));
      if (!permitted(actor)) return denied;

      try {
        context.signal?.throwIfAborted();
        if (!permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
        const device = await deviceStore.getDeviceById(deviceId);
        if (!device) return denied;
        const credentials = await deviceStore.getCredentials(deviceId);
        if (!credentials || (credentials.protocol !== 'snmpv2c' && credentials.protocol !== 'snmpv3')) {
          return { success: false, errorCode: 'SNMP_CREDENTIAL_UNAVAILABLE', error: '该网络设备尚未配置可用的 SNMP 只读凭据（或凭据需轮换）' };
        }
        let authorizedAddress: string, baseSnmpConfig: SnmpConfig;
        try { authorizedAddress = (await authorizeTarget({ host: device.host, port: device.snmp_port })).address; }
        catch (err) { return { success: false, errorCode: stableSnmpError(err), error: '目标网络设备地址不符合安全访问策略' }; }
        try {
          baseSnmpConfig = toSnmpConfig({ id: device.id, host: device.host, snmpPort: device.snmp_port, model: device.model, osVersion: device.os_version, collectionEnabled: device.collection_enabled }, credentials, authorizedAddress);
        } catch (err) { return { success: false, errorCode: stableSnmpError(err), error: '网络设备 SNMP 凭据不符合安全策略' }; }

        if (!deviceIdentityUnchanged(device, await deviceStore.getDeviceById(deviceId)) || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;

        const deadlineAt = now() + totalDeadlineMs, adapter = createAdapter();
        let snmpTimedOut = false;
        const runSnmpCall = async <T>(fn: (cfg: SnmpConfig) => Promise<T>): Promise<T> => {
          context.signal?.throwIfAborted();
          const remaining = Math.floor(deadlineAt - now());
          if (snmpTimedOut || remaining < MIN_SNMP_TIMEOUT_MS) { snmpTimedOut = true; throw Object.assign(new Error('SNMP_TIMEOUT'), { code: 'SNMP_TIMEOUT' }); }
          const timeoutMs = Math.max(MIN_SNMP_TIMEOUT_MS, Math.min(30_000, Math.min(perCallTimeoutMs, remaining)));
          const retries = remaining >= timeoutMs * 2 + 500 ? 1 : 0, outerMs = Math.min(timeoutMs * (retries + 1) + 300, remaining + 200);
          const callAbort = new AbortController();
          const onParentAbort = () => callAbort.abort(context.signal?.reason ?? new Error('INVESTIGATION_ABORTED'));
          if (context.signal) { if (context.signal.aborted) onParentAbort(); else context.signal.addEventListener('abort', onParentAbort, { once: true }); }
          const timer = setTimeout(() => callAbort.abort(Object.assign(new Error('SNMP_TIMEOUT'), { code: 'SNMP_TIMEOUT' })), outerMs);
          const op = fn({ ...baseSnmpConfig, timeoutMs, retries, signal: callAbort.signal });
          op.catch(() => undefined);
          try { return await withTimeout(raceWithAbort(op, callAbort.signal), outerMs + 50, 'SNMP_TIMEOUT'); }
          catch (err) { if (stableSnmpError(err) === 'SNMP_TIMEOUT' || context.signal?.aborted) snmpTimedOut = true; throw err; }
          finally { clearTimeout(timer); context.signal?.removeEventListener('abort', onParentAbort); }
        };

        let probe: HuaweiProbeResult;
        try { probe = await runSnmpCall(cfg => adapter.probe(cfg)); }
        catch (err) {
          return context.signal?.aborted
            ? { success: false, errorCode: 'INVESTIGATION_ABORTED', error: '网络设备现场调查已取消' }
            : { success: false, errorCode: stableSnmpError(err), error: '网络设备 SNMP 现场探测失败' };
        }
        if (!probe.reachable) return { success: false, errorCode: 'SNMP_UNREACHABLE', error: '网络设备 SNMP 探测不可达' };

        const degraded: Array<{ section: string; reason: string }> = [];
        let systemMetrics: NetworkDeviceSystemMetricRow[] | null = null;
        try {
          systemMetrics = (await runSnmpCall(cfg => adapter.collectSystemMetrics(cfg, device.os_version ?? undefined)))
            .map(o => ({ metric_id: o.metricId, value: o.value, quality: o.quality, ...(o.reason ? { reason: o.reason } : {}) }));
        } catch (err) { context.signal?.throwIfAborted(); degraded.push({ section: 'system_metrics', reason: stableSnmpError(err) }); }

        let interfaceSummary: NetworkDeviceInterfaceSummary | null = null, interfaces: NetworkDeviceInterfaceRow[] | null = null, truncated = false;
        try {
          const sum = summarizeNetworkInterfaces(await runSnmpCall(cfg => adapter.collectInterfaces(cfg)), includeHealthy);
          interfaceSummary = sum.summary; interfaces = sum.interfaces; truncated = sum.truncated;
        } catch (err) { context.signal?.throwIfAborted(); degraded.push({ section: 'interfaces', reason: stableSnmpError(err) }); }

        const observedAt = new Date(now()).toISOString();
        context.signal?.throwIfAborted();
        if (!deviceIdentityUnchanged(device, await deviceStore.getDeviceById(deviceId)) || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
        return {
          success: true,
          data: {
            networkDeviceId: deviceId, vendor: device.vendor, model: sanitizeDiagnosticText(device.model, 64), os_version: sanitizeDiagnosticText(device.os_version, 64),
            source: 'snmp_direct', snmp_protocol: credentials.protocol, observedAt,
            probe: {
              reachable: true, sys_name: sanitizeDiagnosticText(probe.sysName, 96), sys_descr: sanitizeDiagnosticText(probe.sysDescr, 180),
              uptime_seconds: typeof probe.uptimeSeconds === 'number' && Number.isFinite(probe.uptimeSeconds) ? probe.uptimeSeconds : null,
              quality: probe.quality, ...(probe.reason ? { reason: probe.reason } : {}),
            },
            system_metrics: systemMetrics, interface_summary: interfaceSummary, interfaces, truncated,
            ...(degraded.length ? { degraded_sections: degraded } : {}),
          },
        };
      } catch { return { success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_UNAVAILABLE', error: '网络设备现场状态读取失败或调查权限已变化' }; }
    },
  };
}

export const readNetworkDeviceStatusTool: AnyAgentTool = createReadNetworkDeviceStatusTool();
