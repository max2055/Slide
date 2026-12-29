export type HertzBeatResourceKind = 'instance' | 'server' | 'network-device';
export type HertzBeatMetricApp =
  | 'postgresql'
  | 'mysql'
  | 'oracle'
  | 'dm'
  | 'linux'
  | 'ubuntu'
  | 'centos'
  | 'huawei_switch'
  | 'snmp_if_mib';

export interface HertzBeatBinding {
  readonly sourceId: string;
  readonly resourceKind: HertzBeatResourceKind;
  readonly resourceId: number;
  readonly resourceHost: string;
  readonly resourcePort: number;
  readonly app: HertzBeatMetricApp;
  readonly monitorId: number;
  readonly monitorRevision: string;
  readonly verifiedFromMs: number;
  readonly monitorHost: string;
  readonly monitorPort: number;
  readonly monitorInstance: string;
  readonly database?: string;
  readonly historyFromMs?: number;
  readonly managed?: true;
  readonly ownerKey?: string;
}

export function unbracketHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}
