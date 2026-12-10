import { isIP } from 'node:net';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { hertzBeatJobStart, verifyHertzBeatMonitor } from './monitor-snapshot.js';
import { object, readBoundedBody } from './transport.js';
import type { ManagedDatabaseApp } from './managed-bindings.js';
import type { HertzBeatBinding } from './bindings.js';

const ownerPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const monitors = '/api/monitors';
const monitor = '/api/monitor';

export interface DatabaseMonitorTarget { host: string; port: number; database: string }
export interface DatabaseMonitorConfig extends DatabaseMonitorTarget {
  interval: number;
  username: string;
  password: string;
}
export interface ManagedIdentity extends DatabaseMonitorTarget {
  key: string;
  monitorId?: number;
}
export interface ManagedSnapshot {
  monitorId: number;
  revision: string;
  instance: string;
  paused: boolean;
  interval: number;
  jobStartedAt: number;
  unsupportedVersion?: true;
}

export function databaseMonitorTarget(raw: Record<string, unknown>): DatabaseMonitorTarget {
  // In the pilot the collector and inventory share a pinned network address.
  if (typeof raw.host !== 'string' || isIP(raw.host) !== 4 || typeof raw.port !== 'number'
    || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535
    || typeof raw.database !== 'string' || !/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(raw.database)) {
    throw new Error('MONITOR_TARGET_INVALID');
  }
  return { host: raw.host, port: raw.port, database: raw.database };
}

export function monitorInterval(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 30 || raw > 3600) throw new Error('MONITOR_INTERVAL_INVALID');
  return raw;
}

export function databaseMonitorConfig(raw: Record<string, unknown>): DatabaseMonitorConfig {
  const target = databaseMonitorTarget(raw);
  if (typeof raw.username !== 'string' || !/^[A-Za-z_][A-Za-z0-9_$.-]{0,99}$/u.test(raw.username)
    || typeof raw.password !== 'string' || !raw.password.trim() || raw.password.trim() !== raw.password
    || raw.password.length > 200 || /[\x00-\x1f\x7f]/u.test(raw.password) || /^\*+$/u.test(raw.password)) {
    throw new Error('MONITOR_CREDENTIAL_INVALID');
  }
  return { ...target, interval: monitorInterval(raw.interval), username: raw.username, password: raw.password };
}

class NativeRejected extends Error {}

const statusOf = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function createNativeDatabaseManager(
  origin: string, token: () => string, request: typeof fetch = fetch, app: ManagedDatabaseApp = 'postgresql',
) {
  const nativeName = (key: string) => (app === 'mysql' ? 'slide-mysql84-' : 'slide-pg-') + key;
  async function call(path: string, method = 'GET', body?: unknown) {
    const res = await request(new URL(path, origin), {
      method, redirect: 'error', signal: AbortSignal.timeout(6500),
      headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const envelope = object(JSON.parse(await readBoundedBody(res)));
    if (envelope.code !== 0) throw new NativeRejected('MONITOR_REQUEST_REJECTED');
    return envelope.data;
  }

  const mysqlUrl = (target: DatabaseMonitorTarget) => `jdbc:mysql://${target.host}:${target.port}/${target.database}`;

  function verify(raw: unknown, identity: ManagedIdentity): ManagedSnapshot {
    const detail = object(raw);
    const upstream = object(detail.monitor);
    if (!statusOf(upstream.id) || (identity.monitorId !== undefined && upstream.id !== identity.monitorId)
      || upstream.name !== nativeName(identity.key) || object(upstream.labels).slide_owner !== identity.key
      || upstream.instance !== `${identity.host}:${identity.port}` || upstream.scheduleType !== 'interval') {
      throw new Error('MONITOR_OWNERSHIP_UNVERIFIED');
    }
    const binding = {
      app, monitorId: upstream.id, monitorRevision: upstream.gmtUpdate, monitorInstance: upstream.instance,
      monitorHost: identity.host, monitorPort: identity.port, database: identity.database,
    } as HertzBeatBinding;
    const params = Array.isArray(detail.params) && app === 'mysql' ? detail.params.map(object).map(param =>
      param.field === 'url' ? { ...param, paramValue: param.paramValue === mysqlUrl(identity) ? 'verified' : 'configured' } : param
    ) : detail.params;
    if (app === 'mysql' && (!Array.isArray(params) || !params.some(param =>
      object(param).field === 'url' && object(param).paramValue === 'verified'))) {
      throw new Error('MONITOR_TARGET_UNVERIFIED');
    }
    const verified = verifyHertzBeatMonitor(binding, { ...detail, params });
    const jobStartedAt = hertzBeatJobStart(verified.jobId);
    if (!jobStartedAt) throw new Error('MONITOR_JOB_UNVERIFIED');
    return {
      monitorId: binding.monitorId, revision: binding.monitorRevision,
      instance: binding.monitorInstance, paused: verified.status === 0,
      interval: monitorInterval(verified.intervals), jobStartedAt,
    };
  }

  async function find(identity: ManagedIdentity) {
    if (identity.monitorId) {
      const raw = await call(`${monitor}/${identity.monitorId}`);
      return { raw, snapshot: verify(raw, identity) };
    }
    const query = new URLSearchParams({ app, search: nativeName(identity.key), pageSize: '20' });
    const page = object(await call(`${monitors}?${query}`));
    if (!Array.isArray(page.content) || page.totalPages !== 0 && page.totalPages !== 1) throw new Error('MONITOR_LOOKUP_UNVERIFIED');
    const matching = page.content.map(object).filter(value => value.name === nativeName(identity.key));
    if (!matching.length) return null;
    if (matching.length !== 1 || !statusOf(matching[0].id)) throw new Error('MONITOR_LOOKUP_AMBIGUOUS');
    return find({ ...identity, monitorId: Number(matching[0].id) });
  }

  async function enrolled(identity: ManagedIdentity) {
    const task = await find(identity);
    if (!task || app !== 'mysql' || identity.monitorId !== undefined) return task?.snapshot ?? null;
    // Initial enrollment is restricted to a verified 8.4 sample from this job.
    const sample = await call(`${monitor}/${task.snapshot.monitorId}/metrics/basic`);
    if (!sample) return null;
    const data = object(sample);
    if (data.id !== task.snapshot.monitorId || data.app !== app || data.metrics !== 'basic'
      || typeof data.time !== 'number' || data.time < task.snapshot.jobStartedAt
      || !Array.isArray(data.fields) || !Array.isArray(data.valueRows) || data.valueRows.length !== 1) return null;
    const index = data.fields.findIndex(field => object(field).name === 'version');
    const values = object(data.valueRows[0]).values;
    const version = index >= 0 && Array.isArray(values) && values[index] ? object(values[index]).origin : null;
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+/u.test(version)) return null;
    if (/^8\.4\.[0-9]+(?:[._-]|$)/u.test(version) && !/mariadb/iu.test(version)) return task.snapshot;
    if (!task.snapshot.paused) await call(`${monitors}/manage`, 'DELETE', [task.snapshot.monitorId]);
    const paused = await find({ ...identity, monitorId: task.snapshot.monitorId });
    if (!paused?.snapshot.paused) throw new Error('MONITOR_PAUSE_UNVERIFIED');
    return { ...paused.snapshot, unsupportedVersion: true as const };
  }

  function payload(config: DatabaseMonitorConfig, key?: string) {
    const instance = `${config.host}:${config.port}`;
    return {
      monitor: {
        app, name: key ? nativeName(key) : 'Slide 数据库试采', instance, intervals: config.interval,
        scheduleType: 'interval', type: 0, ...(key ? { labels: { slide_owner: key } } : {}),
      },
      params: [
        ['host', 1, config.host], ['port', 0, String(config.port)], ['database', 1, config.database],
        ['timeout', 0, '3000'], ['username', 1, config.username], ['password', 2, config.password],
        ['enableSshTunnel', 1, 'false'], ['sshShareConnection', 1, 'false'],
        ...(app === 'mysql' ? [['url', 1, mysqlUrl(config)]] : []),
      ].map(([field, type, paramValue]) => ({ field, type, paramValue })),
    };
  }

  return async (input: unknown) => {
    const raw = object(input);
    const target = databaseMonitorTarget(raw);
    await authorizeDatabaseTarget({ ...target, dbType: app });
    if (raw.operation === 'detect') {
      await call(`${monitor}/detect`, 'POST', payload(databaseMonitorConfig(raw)));
      return { detected: true };
    }
    if (typeof raw.key !== 'string' || !ownerPattern.test(raw.key)
      || (raw.monitorId !== undefined && !statusOf(raw.monitorId))) throw new Error('MONITOR_IDENTITY_INVALID');
    const identity: ManagedIdentity = { ...target, key: raw.key, monitorId: raw.monitorId as number | undefined };
    switch (raw.operation) {
      case 'lookup': return enrolled(identity);
      case 'create': {
        if (identity.monitorId !== undefined) throw new Error('MONITOR_IDENTITY_INVALID');
        const existing = await find(identity);
        if (existing) return enrolled(identity);
        const config = databaseMonitorConfig(raw);
        const instance = `${config.host}:${config.port}`;
        const scope = new URLSearchParams({ app, search: instance, pageSize: '100' });
        const existingAtEndpoint = object(await call(`${monitors}?${scope}`));
        if (!Array.isArray(existingAtEndpoint.content) || Number(existingAtEndpoint.totalPages) > 1
          || existingAtEndpoint.content.some(item => object(item).instance === instance)) {
          throw new Error('MONITOR_ENDPOINT_IN_USE');
        }
        await call(monitor, 'POST', payload(config, identity.key));
        return enrolled(identity);
      }
      case 'edit': {
        if (!identity.monitorId) throw new Error('MONITOR_IDENTITY_INVALID');
        const current = await find(identity);
        if (!current || current.snapshot.paused) throw new Error('MONITOR_NOT_ACTIVE');
        const interval = monitorInterval(raw.interval);
        const detail = object(current.raw);
        let params = detail.params;
        if (raw.password !== undefined) {
          const replacement = payload(databaseMonitorConfig(raw)).params;
          params = (params as unknown[]).map(object).map(param => {
            const next = replacement.find(item => item.field === param.field);
            return next && (param.field === 'username' || param.field === 'password') ? { ...param, ...next } : param;
          });
        }
        await call(monitor, 'PUT', {
          monitor: { ...object(detail.monitor), intervals: interval },
          params,
          collector: detail.collector,
        });
        return (await find(identity))?.snapshot ?? null;
      }
      case 'retire': {
        if (!identity.monitorId) throw new Error('MONITOR_IDENTITY_INVALID');
        const current = await find(identity);
        if (current && !current.snapshot.paused) await call(`${monitors}/manage`, 'DELETE', [identity.monitorId]);
        const paused = await find(identity);
        if (!paused?.snapshot.paused) throw new Error('MONITOR_PAUSE_UNVERIFIED');
        return paused.snapshot;
      }
      default: throw new Error('MONITOR_OPERATION_INVALID');
    }
  };
}
