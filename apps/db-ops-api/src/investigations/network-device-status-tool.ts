import { actorContextService } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import {
  HuaweiAdapter,
  type HuaweiInterfaceCollection,
  type HuaweiMetricObservation,
  type HuaweiProbeResult,
} from '../network-devices/huawei-adapter.js';
import { toSnmpConfig } from '../network-devices/network-device-collector.js';
import {
  networkDeviceDatabaseService,
  type NetworkDeviceCredentials,
} from '../network-devices/network-device-database-service.js';
import { SnmpClient } from '../network-devices/snmp-client.js';
import type { SnmpConfig } from '../network-devices/snmp-types.js';
import { withTimeout } from '../promise-timeout.js';
import type { NetworkDevicePublicDto } from '../resources/network-device-types.js';
import type { ObservationQuality } from '../resources/types.js';
import { authorizeNetworkDeviceTarget } from '../security/network-device-target-policy.js';
import { rejectPlaintextCredentialArgs } from '../tools/credential-guard.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';

const denied = {
  success: false,
  errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN',
  error: '当前调查无权直连此网络设备',
};

const ALLOWED_ARGS = new Set(['networkDeviceId', 'include_healthy_interfaces']);
const DEFAULT_PER_CALL_TIMEOUT_MS = 2_000;
const DEFAULT_TOTAL_DEADLINE_MS = 8_000;
const MIN_SNMP_TIMEOUT_MS = 250;
const MAX_INTERFACES = 40;

export interface NetworkDeviceSystemMetricRow {
  metric_id: string;
  value: number | null;
  quality: ObservationQuality;
  reason?: string;
}

export interface NetworkDeviceInterfaceSummary {
  total: number;
  oper_up: number;
  oper_down: number;
  admin_down: number;
  testing: number;
  unknown: number;
  interfaces_with_errors_or_discards: number;
  healthy_interfaces_omitted: number;
  counter_semantics: 'cumulative_snapshot_not_rate';
}

export interface NetworkDeviceInterfaceRow {
  if_index: number;
  name: string;
  alias: string | null;
  speed_bps: number | null;
  admin_status: 'up' | 'down' | 'testing' | 'unknown';
  oper_status: 'up' | 'down' | 'testing' | 'unknown';
  in_octets: number | null;
  out_octets: number | null;
  in_errors: number | null;
  out_errors: number | null;
  in_discards: number | null;
  out_discards: number | null;
}

/** Read-only subset of networkDeviceDatabaseService: intentionally excludes all write/status methods. */
export interface NetworkDeviceReadonlyStoreLike {
  getDeviceById(id: number): Promise<NetworkDevicePublicDto | null>;
  getCredentials(id: number): Promise<NetworkDeviceCredentials | null>;
}

export interface NetworkDeviceSnmpAdapterLike {
  probe(config: SnmpConfig): Promise<HuaweiProbeResult>;
  collectSystemMetrics(config: SnmpConfig, firmware?: string, metricIds?: readonly string[]): Promise<HuaweiMetricObservation[]>;
  collectInterfaces(config: SnmpConfig, metricIds?: readonly string[]): Promise<HuaweiInterfaceCollection>;
}

export interface NetworkDeviceStatusToolDependencies {
  deviceStore?: NetworkDeviceReadonlyStoreLike;
  createAdapter?: () => NetworkDeviceSnmpAdapterLike;
  authorizeTarget?: typeof authorizeNetworkDeviceTarget;
  perCallTimeoutMs?: number;
  totalDeadlineMs?: number;
  now?: () => number;
}

function stableSnmpError(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^SNMP_[A-Z0-9_]{2,48}$/.test(code)) return code;
    const reasonCode = (error as { reasonCode?: unknown }).reasonCode;
    if (reasonCode === 'SNMP_TARGET_POLICY_NOT_CONFIGURED') return reasonCode;
    if (typeof reasonCode === 'string' && /^SNMP_TARGET_[A-Z0-9_]+$/.test(reasonCode)) return 'SNMP_TARGET_DENIED';
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/^SNMP_[A-Z0-9_]{2,48}$/.test(message.trim())) return message.trim();
  if (/timeout|timed out/i.test(message)) return 'SNMP_TIMEOUT';
  if (/abort/i.test(message)) return 'INVESTIGATION_ABORTED';
  if (/auth|usm|security/i.test(message)) return 'SNMP_AUTH_FAILED';
  return 'SNMP_RESPONSE_INVALID';
}

function deviceIdentityUnchanged(initial: NetworkDevicePublicDto, current: NetworkDevicePublicDto | null): boolean {
  return Boolean(
    current
    && current.host === initial.host
    && current.snmp_port === initial.snmp_port
    && current.vendor === initial.vendor
    && (current.model ?? null) === (initial.model ?? null)
    && (current.os_version ?? null) === (initial.os_version ?? null)
    && current.hasSnmpCredential === initial.hasSnmpCredential
    && (current.snmpVersion ?? null) === (initial.snmpVersion ?? null),
  );
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('INVESTIGATION_ABORTED'));
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('INVESTIGATION_ABORTED'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function finiteCounter(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function interfaceErrorDropSum(row: NetworkDeviceInterfaceRow): number {
  return (row.in_errors ?? 0) + (row.out_errors ?? 0) + (row.in_discards ?? 0) + (row.out_discards ?? 0);
}

function interfacePriority(row: NetworkDeviceInterfaceRow): number {
  if (row.admin_status !== 'down' && row.oper_status === 'down') return 0; // Unexpected link down
  if (row.admin_status !== 'down' && (row.oper_status === 'unknown' || row.oper_status === 'testing')) return 1;
  if (interfaceErrorDropSum(row) > 0) return 2; // Active errors or discards
  if (row.admin_status === 'down') return 3; // Administratively down
  return 4; // Healthy up/up with zero observed errors/discards
}

/**
 * Pure, deterministic summarizer and abnormal-first selector over a single SNMP IF-MIB snapshot.
 */
export function summarizeNetworkInterfaces(
  collection: HuaweiInterfaceCollection,
  includeHealthyInterfaces = false,
): {
  summary: NetworkDeviceInterfaceSummary;
  interfaces: NetworkDeviceInterfaceRow[];
  truncated: boolean;
} {
  const countersByIfIndex = new Map<number, {
    in_octets: number | null;
    out_octets: number | null;
    in_errors: number | null;
    out_errors: number | null;
    in_discards: number | null;
    out_discards: number | null;
  }>();

  for (const obs of collection.observations) {
    const rawIdx = obs.dimensions?.if_index;
    const ifIndex = rawIdx && /^\d+$/.test(rawIdx) ? Number(rawIdx) : Number.NaN;
    if (!Number.isSafeInteger(ifIndex) || ifIndex < 1) continue;
    const dir = obs.dimensions?.direction;
    if (dir !== 'in' && dir !== 'out') continue;
    const entry = countersByIfIndex.get(ifIndex) ?? {
      in_octets: null,
      out_octets: null,
      in_errors: null,
      out_errors: null,
      in_discards: null,
      out_discards: null,
    };
    const val = finiteCounter(obs.rawValue);
    if (obs.metricId === 'interface_in_bps' && dir === 'in') entry.in_octets = val;
    else if (obs.metricId === 'interface_out_bps' && dir === 'out') entry.out_octets = val;
    else if (obs.metricId === 'interface_error_rate' && dir === 'in') entry.in_errors = val;
    else if (obs.metricId === 'interface_error_rate' && dir === 'out') entry.out_errors = val;
    else if (obs.metricId === 'interface_drop_rate' && dir === 'in') entry.in_discards = val;
    else if (obs.metricId === 'interface_drop_rate' && dir === 'out') entry.out_discards = val;
    countersByIfIndex.set(ifIndex, entry);
  }

  let operUp = 0;
  let operDown = 0;
  let adminDown = 0;
  let testing = 0;
  let unknown = 0;
  let withErrorsOrDrops = 0;

  const allRows: NetworkDeviceInterfaceRow[] = [];
  for (const iface of collection.interfaces) {
    const counters = countersByIfIndex.get(iface.ifIndex);
    const row: NetworkDeviceInterfaceRow = {
      if_index: iface.ifIndex,
      name: sanitizeDiagnosticText(iface.name, 64) ?? `if-${iface.ifIndex}`,
      alias: sanitizeDiagnosticText(iface.alias, 80),
      speed_bps: typeof iface.speedBps === 'number' && Number.isFinite(iface.speedBps) && iface.speedBps >= 0
        ? iface.speedBps
        : null,
      admin_status: iface.adminStatus,
      oper_status: iface.operStatus,
      in_octets: counters?.in_octets ?? null,
      out_octets: counters?.out_octets ?? null,
      in_errors: counters?.in_errors ?? null,
      out_errors: counters?.out_errors ?? null,
      in_discards: counters?.in_discards ?? null,
      out_discards: counters?.out_discards ?? null,
    };
    if (row.admin_status === 'down') adminDown += 1;
    else if (row.oper_status === 'up') operUp += 1;
    else if (row.oper_status === 'down') operDown += 1;
    else if (row.oper_status === 'testing') testing += 1;
    else unknown += 1;

    if (interfaceErrorDropSum(row) > 0) withErrorsOrDrops += 1;
    allRows.push(row);
  }

  allRows.sort((a, b) =>
    interfacePriority(a) - interfacePriority(b)
    || interfaceErrorDropSum(b) - interfaceErrorDropSum(a)
    || a.if_index - b.if_index
    || a.name.localeCompare(b.name));

  const healthyCount = allRows.filter(r => interfacePriority(r) === 4).length;
  const filtered = includeHealthyInterfaces ? allRows : allRows.filter(r => interfacePriority(r) < 4);
  const selected = filtered.slice(0, MAX_INTERFACES);
  const truncated = filtered.length > MAX_INTERFACES;
  const healthySelected = selected.filter(r => interfacePriority(r) === 4).length;

  return {
    summary: {
      total: allRows.length,
      oper_up: operUp,
      oper_down: operDown,
      admin_down: adminDown,
      testing,
      unknown,
      interfaces_with_errors_or_discards: withErrorsOrDrops,
      healthy_interfaces_omitted: Math.max(0, healthyCount - healthySelected),
      counter_semantics: 'cumulative_snapshot_not_rate',
    },
    interfaces: selected,
    truncated,
  };
}

export function createReadNetworkDeviceStatusTool(deps: NetworkDeviceStatusToolDependencies = {}): AnyAgentTool {
  const deviceStore: NetworkDeviceReadonlyStoreLike = deps.deviceStore ?? networkDeviceDatabaseService;
  const createAdapter = deps.createAdapter ?? (() => new HuaweiAdapter(new SnmpClient()));
  const authorizeTarget = deps.authorizeTarget ?? authorizeNetworkDeviceTarget;
  const perCallTimeoutMs = Math.max(MIN_SNMP_TIMEOUT_MS, Math.min(30_000, Math.floor(deps.perCallTimeoutMs ?? DEFAULT_PER_CALL_TIMEOUT_MS)));
  const totalDeadlineMs = Math.max(MIN_SNMP_TIMEOUT_MS * 2, Math.floor(deps.totalDeadlineMs ?? DEFAULT_TOTAL_DEADLINE_MS));
  const now = deps.now ?? Date.now;

  return {
    name: 'read_network_device_status',
    description: '在正式运维调查中对已纳管网络设备执行纯只读 SNMP 现场状态快照（sysUpTime/sysName/sysDescr、标准 MIB 系统指标及 IF-MIB 接口状态与累计错包/丢包 Top 列表）。不写库、不触发 SSH CLI；缺失厂商私有 OID 时显式标注 mib_unsupported；需具备 network_devices:manage 权限。',
    group: 'network_ops',
    parameters: {
      type: 'object',
      properties: {
        networkDeviceId: { type: 'integer', minimum: 1, description: 'Slide 已纳管网络设备 ID' },
        include_healthy_interfaces: {
          type: 'boolean',
          description: '是否一并返回正常 up 且无错包/丢包的接口（默认 false，仅优先返回异常/降级/有错包接口并附全量汇总）',
        },
      },
      required: ['networkDeviceId'],
    },
    readOnly: true,
    async handler(args, context) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return denied;
      const credentialViolation = rejectPlaintextCredentialArgs(args, {
        allowCredentialRef: false,
        message: '禁止向网络设备现场调查工具传递凭据或敏感参数',
      });
      if (credentialViolation) return credentialViolation;
      if (Object.keys(args).some(key => !ALLOWED_ARGS.has(key))) return denied;

      const deviceId = args.networkDeviceId;
      if (args.include_healthy_interfaces !== undefined && typeof args.include_healthy_interfaces !== 'boolean') {
        return denied;
      }
      const includeHealthy = args.include_healthy_interfaces === true;
      const actor = context?.actor;
      if (
        !context?.sessionId
        || !context.investigationId
        || context.policyDecision?.allow !== true
        || !actor
        || actor.principalKind === 'service'
        || typeof deviceId !== 'number'
        || !Number.isSafeInteger(deviceId)
        || deviceId <= 0
      ) return denied;

      if (!actor.resourceBoundary?.networkDeviceIds.includes(deviceId)) return denied;

      const permitted = (current: typeof actor) => current.principalKind !== 'service'
        && hasPermission(new Set(current.permissions), 'network_devices:manage')
        && (!current.resourceBoundary || current.resourceBoundary.networkDeviceIds.includes(deviceId));
      if (!permitted(actor)) return denied;

      try {
        context.signal?.throwIfAborted();
        const livePre = await actorContextService.revalidateActor(actor, actor.requestId);
        if (!permitted(livePre)) return denied;

        const device = await deviceStore.getDeviceById(deviceId);
        if (!device) return denied;

        const credentials = await deviceStore.getCredentials(deviceId);
        if (!credentials || (credentials.protocol !== 'snmpv2c' && credentials.protocol !== 'snmpv3')) {
          return {
            success: false,
            errorCode: 'SNMP_CREDENTIAL_UNAVAILABLE',
            error: '该网络设备尚未配置可用的 SNMP 只读凭据（或凭据需轮换）',
          };
        }

        let authorizedAddress: string;
        try {
          const authorized = await authorizeTarget({ host: device.host, port: device.snmp_port });
          authorizedAddress = authorized.address;
        } catch (err) {
          return {
            success: false,
            errorCode: stableSnmpError(err),
            error: '目标网络设备地址不符合安全访问策略',
          };
        }

        let baseSnmpConfig: SnmpConfig;
        try {
          baseSnmpConfig = toSnmpConfig(
            {
              id: device.id,
              host: device.host,
              snmpPort: device.snmp_port,
              model: device.model,
              osVersion: device.os_version,
              collectionEnabled: device.collection_enabled,
            },
            credentials,
            authorizedAddress,
          );
        } catch (err) {
          return {
            success: false,
            errorCode: stableSnmpError(err),
            error: '网络设备 SNMP 凭据不符合安全策略',
          };
        }

        // TOCTOU re-check right before issuing any SNMP UDP traffic
        const currentBeforeSnmp = await deviceStore.getDeviceById(deviceId);
        if (
          !deviceIdentityUnchanged(device, currentBeforeSnmp)
          || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))
        ) return denied;

        const deadlineAt = now() + totalDeadlineMs;
        const adapter = createAdapter();
        let snmpTimedOut = false;

        const runSnmpCall = async <T>(fn: (cfg: SnmpConfig) => Promise<T>): Promise<T> => {
          context.signal?.throwIfAborted();
          if (snmpTimedOut) {
            throw Object.assign(new Error('SNMP_TIMEOUT'), { code: 'SNMP_TIMEOUT' });
          }
          const remaining = Math.floor(deadlineAt - now());
          if (remaining < MIN_SNMP_TIMEOUT_MS) {
            snmpTimedOut = true;
            throw Object.assign(new Error('SNMP_TIMEOUT'), { code: 'SNMP_TIMEOUT' });
          }
          const timeoutMs = Math.max(MIN_SNMP_TIMEOUT_MS, Math.min(30_000, Math.min(perCallTimeoutMs, remaining)));
          const retries = remaining >= timeoutMs * 2 + 500 ? 1 : 0;
          const outerTimeoutMs = Math.min(timeoutMs * (retries + 1) + 300, remaining + 200);
          const callAbort = new AbortController();
          const onParentAbort = () => callAbort.abort(context.signal?.reason ?? new Error('INVESTIGATION_ABORTED'));
          if (context.signal) {
            if (context.signal.aborted) onParentAbort();
            else context.signal.addEventListener('abort', onParentAbort, { once: true });
          }
          const timer = setTimeout(() => {
            callAbort.abort(Object.assign(new Error('SNMP_TIMEOUT'), { code: 'SNMP_TIMEOUT' }));
          }, outerTimeoutMs);
          const callConfig: SnmpConfig = { ...baseSnmpConfig, timeoutMs, retries, signal: callAbort.signal };
          const opPromise = fn(callConfig);
          opPromise.catch(() => undefined);
          try {
            return await withTimeout(
              raceWithAbort(opPromise, callAbort.signal),
              outerTimeoutMs + 50,
              'SNMP_TIMEOUT',
            );
          } catch (err) {
            if (stableSnmpError(err) === 'SNMP_TIMEOUT' || context.signal?.aborted) {
              snmpTimedOut = true;
            }
            throw err;
          } finally {
            clearTimeout(timer);
            context.signal?.removeEventListener('abort', onParentAbort);
          }
        };

        // 1. Probe standard MIB-2 system scalars (sysUpTime, sysName, sysDescr)
        let probe: HuaweiProbeResult;
        try {
          probe = await runSnmpCall((cfg) => adapter.probe(cfg));
        } catch (err) {
          if (context.signal?.aborted) {
            return {
              success: false,
              errorCode: 'INVESTIGATION_ABORTED',
              error: '网络设备现场调查已取消',
            };
          }
          const code = stableSnmpError(err);
          return {
            success: false,
            errorCode: code,
            error: '网络设备 SNMP 现场探测失败',
          };
        }
        if (!probe.reachable) {
          return {
            success: false,
            errorCode: 'SNMP_UNREACHABLE',
            error: '网络设备 SNMP 探测不可达',
          };
        }

        const degradedSections: Array<{ section: string; reason: string }> = [];

        // 2. Standard + vendor system metrics (absent vendor OIDs honestly return quality: 'unknown', reason: 'mib_unsupported')
        let systemMetrics: NetworkDeviceSystemMetricRow[] | null = null;
        try {
          const rawMetrics = await runSnmpCall((cfg) => adapter.collectSystemMetrics(cfg, device.os_version ?? undefined));
          systemMetrics = rawMetrics.map((obs) => ({
            metric_id: obs.metricId,
            value: obs.value,
            quality: obs.quality,
            ...(obs.reason ? { reason: obs.reason } : {}),
          }));
        } catch (err) {
          context.signal?.throwIfAborted();
          degradedSections.push({ section: 'system_metrics', reason: stableSnmpError(err) });
        }

        // 3. IF-MIB interface status + cumulative error/discard counters (abnormal-first)
        let interfaceSummary: NetworkDeviceInterfaceSummary | null = null;
        let interfaces: NetworkDeviceInterfaceRow[] | null = null;
        let truncated = false;
        try {
          const rawInterfaces = await runSnmpCall((cfg) => adapter.collectInterfaces(cfg));
          const summarized = summarizeNetworkInterfaces(rawInterfaces, includeHealthy);
          interfaceSummary = summarized.summary;
          interfaces = summarized.interfaces;
          truncated = summarized.truncated;
        } catch (err) {
          context.signal?.throwIfAborted();
          degradedSections.push({ section: 'interfaces', reason: stableSnmpError(err) });
        }

        const observedAt = new Date(now()).toISOString();
        context.signal?.throwIfAborted();
        const currentAfter = await deviceStore.getDeviceById(deviceId);
        if (
          !deviceIdentityUnchanged(device, currentAfter)
          || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))
        ) return denied;

        return {
          success: true,
          data: {
            networkDeviceId: deviceId,
            vendor: device.vendor,
            model: sanitizeDiagnosticText(device.model, 64),
            os_version: sanitizeDiagnosticText(device.os_version, 64),
            source: 'snmp_direct',
            snmp_protocol: credentials.protocol,
            observedAt,
            probe: {
              reachable: true,
              sys_name: sanitizeDiagnosticText(probe.sysName, 96),
              sys_descr: sanitizeDiagnosticText(probe.sysDescr, 180),
              uptime_seconds: typeof probe.uptimeSeconds === 'number' && Number.isFinite(probe.uptimeSeconds)
                ? probe.uptimeSeconds
                : null,
              quality: probe.quality,
              ...(probe.reason ? { reason: probe.reason } : {}),
            },
            system_metrics: systemMetrics,
            interface_summary: interfaceSummary,
            interfaces,
            truncated,
            ...(degradedSections.length ? { degraded_sections: degradedSections } : {}),
          },
        };
      } catch {
        return {
          success: false,
          errorCode: 'NETWORK_DEVICE_INVESTIGATION_UNAVAILABLE',
          error: '网络设备现场状态读取失败或调查权限已变化',
        };
      }
    },
  };
}

export const readNetworkDeviceStatusTool: AnyAgentTool = createReadNetworkDeviceStatusTool();
