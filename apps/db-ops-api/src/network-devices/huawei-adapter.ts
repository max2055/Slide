import type { ObservationQuality } from '../resources/types.js';
import { DEFAULT_HUAWEI_MIB_CATALOG, getHuaweiMibCatalog, type HuaweiMibCatalog, type HuaweiOidDefinition } from './huawei-mib-catalog.js';
import type { SnmpClient } from './snmp-client.js';
import type { SnmpConfig, SnmpTableRow, SnmpVarbind } from './snmp-types.js';

export interface HuaweiSnmpTransport {
  get(config: SnmpConfig, oids: string[]): Promise<SnmpVarbind[]>;
  table(config: SnmpConfig, rootOid: string): Promise<SnmpTableRow[]>;
}
export interface HuaweiMetricObservation {
  metricId: string; value: number | null; dimensions?: Record<string, string>;
  observedAt: Date; quality: ObservationQuality; source: 'snmpv2c' | 'snmpv3'; reason?: string; rawValue?: number;
}
export interface HuaweiProbeResult {
  reachable: boolean; sysName?: string; sysDescr?: string; uptimeSeconds?: number;
  observedAt: Date; quality: ObservationQuality; reason?: string;
}
export interface HuaweiInterfaceSnapshot {
  ifIndex: number; name: string; alias?: string; speedBps: number | null;
  adminStatus: 'up' | 'down' | 'testing' | 'unknown'; operStatus: 'up' | 'down' | 'testing' | 'unknown';
}
export interface HuaweiInterfaceCollection {
  interfaces: HuaweiInterfaceSnapshot[]; observations: HuaweiMetricObservation[]; observedAt: Date;
}
interface CounterState { value: bigint; bits: 32 | 64; observedAt: number; }
type Clock = () => Date;

const unwrap = (v: unknown): unknown => v && typeof v === 'object' && 'value' in v ? (v as { value: unknown }).value : v;
function numberValue(value: unknown): number | null {
  const raw = unwrap(value);
  if (typeof raw === 'bigint') return Number(raw);
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : '';
  if (!text.trim()) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}
function integerValue(value: unknown): bigint | null {
  const raw = unwrap(value);
  if (typeof raw === 'bigint') return raw >= 0n ? raw : null;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : '').trim();
  if (!/^\d+$/.test(text)) return null;
  try { return BigInt(text); } catch { return null; }
}
function textValue(value: unknown): string | undefined {
  const raw = unwrap(value);
  return typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : raw == null ? undefined : String(raw);
}
function mapStatus(value: unknown): HuaweiInterfaceSnapshot['operStatus'] {
  const n = numberValue(value), s = String(unwrap(value)).toLowerCase();
  return n === 1 || s === 'up' ? 'up' : n === 2 || s === 'down' ? 'down' : n === 3 || s === 'testing' ? 'testing' : 'unknown';
}
const roundMetric = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
const byOid = (varbinds: SnmpVarbind[]) => new Map(varbinds.map((v) => [v.oid, v]));
const qualityFor = (v: number | null, reason?: string): ObservationQuality => v == null ? 'unknown' : reason ? 'degraded' : 'good';

function rowValue(row: SnmpTableRow, def: HuaweiOidDefinition, column: number, names: string[] = [], tableOid?: string): unknown {
  const values = row.values ?? {}, inWalked = !tableOid || def.oid.startsWith(`${tableOid}.1.`);
  const candidates = inWalked ? [def.oid, def.oid.split('.').at(-1)!, String(column), ...names] : [def.oid, ...names];
  for (const key of candidates) if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
  return undefined;
}

export class HuaweiAdapter {
  private readonly counters = new Map<string, CounterState>();
  private readonly lastUptimeSeconds = new Map<string, number>();

  constructor(
    private readonly client: Pick<SnmpClient, 'get' | 'table'> | HuaweiSnmpTransport,
    private readonly catalog: HuaweiMibCatalog = DEFAULT_HUAWEI_MIB_CATALOG,
    private readonly clock: Clock = () => new Date(),
  ) {}

  async probe(config: SnmpConfig): Promise<HuaweiProbeResult> {
    const observedAt = this.clock(), sc = this.catalog.scalars;
    const values = byOid(await this.client.get(config, [sc.sysUpTime.oid, sc.sysName.oid, sc.sysDescr.oid]));
    const uptime = this.scaledNumber(values.get(sc.sysUpTime.oid), sc.sysUpTime);
    return {
      reachable: true, sysName: textValue(values.get(sc.sysName.oid)), sysDescr: textValue(values.get(sc.sysDescr.oid)),
      uptimeSeconds: uptime ?? undefined, observedAt, quality: uptime == null ? 'degraded' : 'good', reason: uptime == null ? 'uptime_missing' : undefined,
    };
  }

  async collectSystemMetrics(config: SnmpConfig, firmware?: string, metricIds?: readonly string[]): Promise<HuaweiMetricObservation[]> {
    const catalog = firmware ? getHuaweiMibCatalog(firmware, [this.catalog]) : this.catalog;
    const requested = metricIds ? new Set(metricIds) : null;
    const defs: Array<[string, HuaweiOidDefinition | undefined]> = ([
      ['device_uptime_seconds', catalog.scalars.sysUpTime], ['device_cpu_percent', catalog.vendorMetrics.cpu],
      ['device_memory_percent', catalog.vendorMetrics.memory], ['device_temperature_celsius', catalog.vendorMetrics.temperature],
    ] as Array<[string, HuaweiOidDefinition | undefined]>).filter(([id]) => !requested || requested.has(id));
    if (!defs.length) return [];
    const values = byOid(await this.client.get(config, defs.flatMap(([, d]) => d ? [d.oid] : [])));
    const observedAt = this.clock(), source = config.version === 2 ? 'snmpv2c' as const : 'snmpv3' as const;
    return defs.map(([metricId, def]) => {
      if (!def) return this.metric(metricId, null, observedAt, 'unknown', source, 'mib_unsupported');
      const numeric = this.scaledNumber(values.get(def.oid), def);
      let reason: string | undefined = numeric == null ? 'value_missing' : undefined, value = numeric;
      if (value != null && metricId.includes('percent') && (value < 0 || value > 100)) { value = null; reason = 'value_out_of_range'; }
      if (metricId === 'device_uptime_seconds' && value != null) {
        const key = JSON.stringify([config.host, config.port ?? 161]), prev = this.lastUptimeSeconds.get(key);
        if (prev != null && value < prev) reason = 'device_rebooted';
        this.lastUptimeSeconds.set(key, value);
      }
      return this.metric(metricId, value, observedAt, qualityFor(value, reason), source, reason, numeric ?? undefined);
    });
  }

  async collectInterfaces(config: SnmpConfig, metricIds?: readonly string[]): Promise<HuaweiInterfaceCollection> {
    const observedAt = this.clock(), requested = metricIds ? new Set(metricIds) : null, ifc = this.catalog.interfaces;
    const rows = await this.client.table(config, ifc.tableOid);
    if (!Array.isArray(rows) || rows.length > 2_000) throw new Error('SNMP_TABLE_LIMIT');
    const interfaces: HuaweiInterfaceSnapshot[] = [], observations: HuaweiMetricObservation[] = [];
    const source = config.version === 2 ? 'snmpv2c' as const : 'snmpv3' as const;
    const counterSpecs: ReadonlyArray<[string, 'in' | 'out', HuaweiOidDefinition, HuaweiOidDefinition, number, number, string[], string[]]> = [
      ['interface_in_bps', 'in', ifc.ifHCInOctets, ifc.ifInOctets, 6, 10, ['ifHCInOctets'], ['ifInOctets']],
      ['interface_out_bps', 'out', ifc.ifHCOutOctets, ifc.ifOutOctets, 10, 16, ['ifHCOutOctets'], ['ifOutOctets']],
      ['interface_error_rate', 'in', ifc.ifInErrors, ifc.ifInErrors, 14, 14, ['ifInErrors'], ['ifInErrors']],
      ['interface_error_rate', 'out', ifc.ifOutErrors, ifc.ifOutErrors, 20, 20, ['ifOutErrors'], ['ifOutErrors']],
      ['interface_drop_rate', 'in', ifc.ifInDiscards, ifc.ifInDiscards, 13, 13, ['ifInDiscards'], ['ifInDiscards']],
      ['interface_drop_rate', 'out', ifc.ifOutDiscards, ifc.ifOutDiscards, 19, 19, ['ifOutDiscards'], ['ifOutDiscards']],
    ];
    for (const row of rows) {
      const ifIndex = numberValue(row.index) ?? numberValue(rowValue(row, ifc.ifIndex, 1, [], ifc.tableOid));
      if (ifIndex == null || !Number.isSafeInteger(ifIndex) || ifIndex < 1) continue;
      const name = textValue(rowValue(row, ifc.ifDescr, 2, ['ifDescr', 'ifName'], ifc.tableOid)) || `if-${ifIndex}`;
      const alias = textValue(rowValue(row, ifc.ifAlias, 18, ['ifAlias'], ifc.tableOid));
      const speedBps = numberValue(rowValue(row, ifc.ifSpeed, 5, ['ifSpeed'], ifc.tableOid));
      const adminStatus = mapStatus(rowValue(row, ifc.ifAdminStatus, 7, ['ifAdminStatus'], ifc.tableOid));
      const operStatus = mapStatus(rowValue(row, ifc.ifOperStatus, 8, ['ifOperStatus'], ifc.tableOid));
      interfaces.push({ ifIndex, name, alias, speedBps, adminStatus, operStatus });
      const baseDims = { interface: name, if_index: String(ifIndex) };
      if (!requested || requested.has('interface_oper_status')) {
        observations.push(this.metric('interface_oper_status', operStatus === 'up' ? 1 : operStatus === 'down' ? 0 : null, observedAt, operStatus === 'unknown' ? 'unknown' : 'good', source, operStatus === 'unknown' ? 'status_unknown' : undefined, undefined, baseDims));
      }
      for (const [metricId, direction, pref, fb, pCol, fCol, pNames, fNames] of counterSpecs) {
        if (requested && !requested.has(metricId)) continue;
        const prefVal = integerValue(rowValue(row, pref, pCol, pNames, ifc.tableOid));
        const [current, bits]: [bigint | null, 32 | 64] = prefVal != null ? [prefVal, 64] : [integerValue(rowValue(row, fb, fCol, fNames, ifc.tableOid)), 32];
        const res = this.rate(JSON.stringify([config.host, config.port ?? 161, ifIndex, metricId, direction]), current, bits, observedAt.getTime());
        observations.push(this.metric(metricId, metricId.endsWith('_bps') && res.value != null ? res.value * 8 : res.value, observedAt, res.quality, source, res.reason, current == null || current > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(current), { ...baseDims, direction }));
      }
    }
    return { interfaces, observations, observedAt };
  }

  private rate(key: string, current: bigint | null, bits: 32 | 64, observedAt: number): { value: number | null; quality: ObservationQuality; reason?: string } {
    if (current == null || current < 0n) return { value: null, quality: 'unknown', reason: 'counter_missing' };
    const prev = this.counters.get(key);
    this.counters.set(key, { value: current, bits, observedAt });
    if (!prev) return { value: null, quality: 'unknown', reason: 'counter_baseline' };
    const elapsed = Math.max(1, (observedAt - prev.observedAt) / 1_000);
    let delta = current - prev.value;
    if (delta < 0n) {
      const mod = 2n ** BigInt(prev.bits);
      if (prev.value > (mod * 9n) / 10n) delta = current + mod - prev.value;
      else return { value: null, quality: 'unknown', reason: 'counter_reset' };
    }
    const numDelta = Number(delta);
    return Number.isFinite(numDelta) ? { value: roundMetric(numDelta / elapsed), quality: 'good' } : { value: null, quality: 'unknown', reason: 'counter_overflow' };
  }

  private scaledNumber(v: unknown, def: HuaweiOidDefinition): number | null { const n = numberValue(v); return n == null ? null : roundMetric(n * def.scale); }
  private metric(metricId: string, value: number | null, observedAt: Date, quality: ObservationQuality, source: 'snmpv2c' | 'snmpv3', reason?: string, rawValue?: number, dimensions?: Record<string, string>): HuaweiMetricObservation {
    return { metricId, value, observedAt, quality, source, ...(dimensions ? { dimensions } : {}), ...(reason ? { reason } : {}), ...(rawValue === undefined ? {} : { rawValue }) };
  }
}
