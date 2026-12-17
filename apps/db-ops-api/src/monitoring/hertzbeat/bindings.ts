import { isIP } from 'node:net';
import { Value } from '@sinclair/typebox/value';
import { Type, type Static } from '@sinclair/typebox';

const resourceKinds = ['instance', 'server', 'network-device'] as const;
const templateKinds = {
  postgresql: 'instance',
  mysql: 'instance',
  oracle: 'instance',
  dm: 'instance',
  linux: 'server',
  ubuntu: 'server',
  centos: 'server',
  huawei_switch: 'network-device',
  snmp_if_mib: 'network-device',
} as const;

export type HertzBeatResourceKind = typeof resourceKinds[number];
export type HertzBeatMetricApp = keyof typeof templateKinds;

const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const port = Type.Integer({ minimum: 1, maximum: 65535 });
const host = Type.String({ minLength: 1, maxLength: 253 });
const monitorRevision = /^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-][0-2]\d:[0-5]\d)?$/u;
const bindingSchema = Type.Object({
  sourceId: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$' }),
  resourceKind: Type.Union(resourceKinds.map(kind => Type.Literal(kind))),
  resourceId: id,
  resourceHost: host,
  resourcePort: port,
  app: Type.Union([
    Type.Literal('postgresql'), Type.Literal('mysql'), Type.Literal('oracle'), Type.Literal('dm'),
    Type.Literal('linux'), Type.Literal('ubuntu'), Type.Literal('centos'),
    Type.Literal('huawei_switch'), Type.Literal('snmp_if_mib'),
  ]),
  monitorId: id,
  monitorRevision: Type.String({ minLength: 19, maxLength: 35 }),
  verifiedFromMs: id,
  monitorHost: host,
  monitorPort: port,
  monitorInstance: Type.String({ minLength: 1, maxLength: 100 }),
  database: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  historyFromMs: Type.Optional(id),
  managed: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });

export type HertzBeatBinding = Readonly<Static<typeof bindingSchema>>;

function safeHost(host: string): boolean {
  if (host !== host.trim()) return false;
  const address = unbracketHost(host);
  if (address !== host) return isIP(address) === 6;
  return isIP(address) !== 0 || /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(host);
}

export function unbracketHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function validBinding(binding: HertzBeatBinding): boolean {
  if (binding.monitorRevision !== binding.monitorRevision.trim() || !monitorRevision.test(binding.monitorRevision)) return false;
  if (binding.sourceId !== binding.sourceId.trim() || binding.monitorInstance !== binding.monitorInstance.trim()) return false;
  if (binding.resourceKind !== templateKinds[binding.app] || !safeHost(binding.resourceHost)
    || !safeHost(binding.monitorHost) || !/^[A-Za-z0-9_.:\[\]-]+$/u.test(binding.monitorInstance)
    || binding.monitorInstance === '.' || binding.monitorInstance === '..') return false;
  if (binding.app === 'oracle' && !binding.database) return false;
  if (binding.database !== undefined) {
    if (!['postgresql', 'mysql', 'oracle'].includes(binding.app)) return false;
    if (binding.database !== binding.database.trim() || /[\u0000-\u001f\u007f]/u.test(binding.database)) return false;
  }
  return true;
}

export function readHertzBeatBindings(env: NodeJS.ProcessEnv = process.env): readonly HertzBeatBinding[] {
  const raw = env.SLIDE_HERTZBEAT_BINDINGS;
  if (!raw) return [];
  try {
    const bindings: unknown = JSON.parse(raw);
    if (!Value.Check(Type.Array(bindingSchema), bindings) || !bindings.every(validBinding)) return [];
    const resourceKeys = new Set(bindings.map(binding => `${binding.resourceKind}:${binding.resourceId}`));
    const monitorKeys = new Set(bindings.map(binding => `${binding.sourceId}:${binding.monitorId}`));
    const historyKeys = new Set(bindings.map(binding => `${binding.sourceId}:${binding.app}:${binding.monitorInstance}`));
    if ([resourceKeys, monitorKeys, historyKeys].some(keys => keys.size !== bindings.length)) return [];
    return Object.freeze(bindings.map(binding => Object.freeze(binding)));
  } catch {
    return [];
  }
}
