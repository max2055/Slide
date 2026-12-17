import { unbracketHost, type HertzBeatBinding } from './bindings.js';
import { object } from './transport.js';

const revisionPattern = /^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-][0-2]\d:[0-5]\d)?$/u;
// HertzBeat 1.9.1 SnowFlakeIdWorker uses 4 worker bits and 8 sequence bits.
const jobEpochMs = 1622476800000;

export interface HertzBeatMonitorSnapshot {
  jobId: unknown;
  createdAt: unknown;
  updatedAt: unknown;
  status: unknown;
  scheduleType: unknown;
  intervals: unknown;
}

function unavailable(): never {
  throw new Error('HERTZBEAT_UPSTREAM_UNAVAILABLE');
}

function switchDisabled(value: unknown): boolean {
  return value == null || value === '' || value === 'false';
}

export function hertzBeatJobStart(jobId: unknown): number | undefined {
  if (typeof jobId === 'number' && Number.isSafeInteger(jobId) && jobId > 0) {
    return Math.floor(jobId / 4096) + jobEpochMs;
  }
}

export function verifyHertzBeatMonitor(binding: HertzBeatBinding, raw: unknown, display = false): HertzBeatMonitorSnapshot {
  const detail = object(raw);
  const monitor = object(detail.monitor);
  if (monitor.id !== binding.monitorId || monitor.app !== binding.app || monitor.instance !== binding.monitorInstance
    || (!binding.managed && (typeof monitor.gmtUpdate !== 'string' || monitor.gmtUpdate !== monitor.gmtUpdate.trim() || !revisionPattern.test(monitor.gmtUpdate)))
    || (monitor.scrape != null && monitor.scrape !== '' && monitor.scrape !== 'static')
    || (monitor.type != null && monitor.type !== 0)) return unavailable();
  if (!binding.managed && monitor.gmtUpdate !== binding.monitorRevision) {
    const jobStart = hertzBeatJobStart(monitor.jobId);
    if (!display || jobStart === undefined || jobStart <= binding.verifiedFromMs) return unavailable();
  }

  if (!Array.isArray(detail.params)) return unavailable();
  const params = detail.params.map(object);
  const parameter = (name: string) => {
    const values = params.filter(param => param.field === name);
    if (values.length > 1) return unavailable();
    return values[0]?.paramValue;
  };
  const host = parameter('host');
  const port = parameter('port');
  const url = parameter('url');
  const verifiedDirectUrl = url === 'verified' && (binding.app === 'mysql' || binding.app === 'oracle');
  const contextName = parameter('contextName');
  if (typeof host !== 'string' || unbracketHost(host) !== unbracketHost(binding.monitorHost)
    || port !== String(binding.monitorPort)
    || (!binding.managed && url != null && url !== '' && !verifiedDirectUrl)
    || !switchDisabled(parameter('enableSshTunnel')) || !switchDisabled(parameter('useProxy'))
    || (contextName != null && contextName !== '')
    || (!binding.managed && binding.database !== undefined && parameter('database') !== binding.database)) return unavailable();
  return {
    jobId: monitor.jobId, createdAt: monitor.gmtCreate, updatedAt: monitor.gmtUpdate,
    status: monitor.status, scheduleType: monitor.scheduleType, intervals: monitor.intervals,
  };
}

type MonitorIdentity = Partial<Pick<HertzBeatMonitorSnapshot, 'jobId' | 'createdAt' | 'updatedAt'>>;
export function sameHertzBeatMonitor(before: MonitorIdentity, after: MonitorIdentity): boolean {
  return before.jobId === after.jobId && before.createdAt === after.createdAt && before.updatedAt === after.updatedAt;
}
