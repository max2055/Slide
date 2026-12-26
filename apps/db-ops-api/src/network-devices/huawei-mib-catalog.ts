import type { SnmpVarbind } from './snmp-types.js';

export interface HuaweiOidDefinition {
  oid: string;
  unit: 'raw' | 'ticks' | 'bytes' | 'bits_per_second' | 'percent' | 'celsius' | 'status' | 'text';
  scale: number;
}
export interface HuaweiVendorMetricDefinition extends HuaweiOidDefinition { unit: 'percent' | 'celsius'; }

export interface HuaweiMibCatalog {
  fixtureVersion: string;
  firmwarePattern: string;
  scalars: { sysUpTime: HuaweiOidDefinition; sysName: HuaweiOidDefinition; sysDescr: HuaweiOidDefinition };
  interfaces: {
    tableOid: string; ifIndex: HuaweiOidDefinition; ifDescr: HuaweiOidDefinition; ifAlias: HuaweiOidDefinition;
    ifSpeed: HuaweiOidDefinition; ifAdminStatus: HuaweiOidDefinition; ifOperStatus: HuaweiOidDefinition;
    ifHCInOctets: HuaweiOidDefinition; ifHCOutOctets: HuaweiOidDefinition; ifInOctets: HuaweiOidDefinition;
    ifOutOctets: HuaweiOidDefinition; ifInErrors: HuaweiOidDefinition; ifOutErrors: HuaweiOidDefinition;
    ifInDiscards: HuaweiOidDefinition; ifOutDiscards: HuaweiOidDefinition;
  };
  vendorMetrics: { cpu?: HuaweiVendorMetricDefinition; memory?: HuaweiVendorMetricDefinition; temperature?: HuaweiVendorMetricDefinition };
}

export interface HuaweiMibFixture {
  fixtureVersion: string;
  firmwarePattern: string;
  vendorMetrics: Partial<{ cpu: HuaweiVendorMetricDefinition; memory: HuaweiVendorMetricDefinition; temperature: HuaweiVendorMetricDefinition }>;
}

const scalar = (oid: string, unit: HuaweiOidDefinition['unit'], scale = 1): HuaweiOidDefinition => ({ oid, unit, scale });

export const DEFAULT_HUAWEI_MIB_CATALOG: HuaweiMibCatalog = Object.freeze({
  fixtureVersion: 'standard-mib-2',
  firmwarePattern: '.*',
  scalars: { sysUpTime: scalar('1.3.6.1.2.1.1.3.0', 'ticks', 0.01), sysName: scalar('1.3.6.1.2.1.1.5.0', 'text'), sysDescr: scalar('1.3.6.1.2.1.1.1.0', 'text') },
  interfaces: {
    tableOid: '1.3.6.1.2.1.2.2',
    ifIndex: scalar('1.3.6.1.2.1.2.2.1.1', 'raw'), ifDescr: scalar('1.3.6.1.2.1.2.2.1.2', 'text'),
    ifAlias: scalar('1.3.6.1.2.1.31.1.1.1.18', 'text'), ifSpeed: scalar('1.3.6.1.2.1.2.2.1.5', 'raw'),
    ifAdminStatus: scalar('1.3.6.1.2.1.2.2.1.7', 'status'), ifOperStatus: scalar('1.3.6.1.2.1.2.2.1.8', 'status'),
    ifHCInOctets: scalar('1.3.6.1.2.1.31.1.1.1.6', 'bytes'), ifHCOutOctets: scalar('1.3.6.1.2.1.31.1.1.1.10', 'bytes'),
    ifInOctets: scalar('1.3.6.1.2.1.2.2.1.10', 'bytes'), ifOutOctets: scalar('1.3.6.1.2.1.2.2.1.16', 'bytes'),
    ifInErrors: scalar('1.3.6.1.2.1.2.2.1.14', 'raw'), ifOutErrors: scalar('1.3.6.1.2.1.2.2.1.20', 'raw'),
    ifInDiscards: scalar('1.3.6.1.2.1.2.2.1.13', 'raw'), ifOutDiscards: scalar('1.3.6.1.2.1.2.2.1.19', 'raw'),
  },
  vendorMetrics: {},
});

const OID_PATTERN = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))+$/;
const ALL_UNITS = ['raw', 'ticks', 'bytes', 'bits_per_second', 'percent', 'celsius', 'status', 'text'];

function validateOidDefinition(value: unknown, vendor: boolean): HuaweiOidDefinition {
  if (!value || typeof value !== 'object') throw new Error('HUAWEI_MIB_FIXTURE_INVALID');
  const def = value as Partial<HuaweiOidDefinition>;
  if (typeof def.oid !== 'string' || !OID_PATTERN.test(def.oid) || def.oid.length > 128
    || (vendor && !def.oid.startsWith('1.3.6.1.4.1.2011.'))
    || typeof def.scale !== 'number' || !Number.isFinite(def.scale) || def.scale <= 0
    || typeof def.unit !== 'string' || !(vendor ? ['percent', 'celsius'] : ALL_UNITS).includes(def.unit)) {
    throw new Error('HUAWEI_MIB_FIXTURE_INVALID');
  }
  return { oid: def.oid, unit: def.unit as HuaweiOidDefinition['unit'], scale: def.scale };
}

export function createHuaweiMibCatalog(fixture: HuaweiMibFixture): HuaweiMibCatalog {
  if (!fixture || typeof fixture.fixtureVersion !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(fixture.fixtureVersion)
    || typeof fixture.firmwarePattern !== 'string' || fixture.firmwarePattern.length > 128
    || !fixture.vendorMetrics || typeof fixture.vendorMetrics !== 'object') {
    throw new Error('HUAWEI_MIB_FIXTURE_INVALID');
  }
  try { new RegExp(fixture.firmwarePattern); } catch { throw new Error('HUAWEI_MIB_FIXTURE_INVALID'); }
  const vendorMetrics: HuaweiMibCatalog['vendorMetrics'] = {};
  for (const key of ['cpu', 'memory', 'temperature'] as const) {
    if (fixture.vendorMetrics[key] !== undefined) {
      vendorMetrics[key] = validateOidDefinition(fixture.vendorMetrics[key], true) as HuaweiVendorMetricDefinition;
    }
  }
  return {
    fixtureVersion: fixture.fixtureVersion, firmwarePattern: fixture.firmwarePattern,
    scalars: DEFAULT_HUAWEI_MIB_CATALOG.scalars, interfaces: DEFAULT_HUAWEI_MIB_CATALOG.interfaces, vendorMetrics,
  };
}

export function getHuaweiMibCatalog(firmware: string | null | undefined, catalogs: HuaweiMibCatalog[] = []): HuaweiMibCatalog {
  if (typeof firmware !== 'string') return DEFAULT_HUAWEI_MIB_CATALOG;
  for (const catalog of catalogs) {
    try { if (new RegExp(catalog.firmwarePattern).test(firmware)) return catalog; } catch { /* ignore invalid runtime entry */ }
  }
  return DEFAULT_HUAWEI_MIB_CATALOG;
}

export const valueFromVarbind = (varbind: SnmpVarbind | undefined): unknown =>
  varbind && typeof varbind === 'object' && 'value' in varbind ? varbind.value : undefined;
