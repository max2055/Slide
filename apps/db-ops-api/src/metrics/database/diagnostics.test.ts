import { describe, expect, it, vi } from 'vitest';
import { bindDatabaseDriver, collectDatabase } from './collector.js';
import { diagnosticReads } from './diagnostics.js';
import { implementationId } from './catalog.js';
import { createConfigurationRegistry } from '../config/registry.js';
import { vendorCounterTransport } from '../config/vendor-counter.js';
import type { Transport } from '../packages/adapters.js';
import { runPackage, type PackageExecution, type PackageResult } from '../packages/runner.js';
import { RegisteredCapabilityCatalog } from '../templates/catalog.js';
import { resolvePolicy } from '../policy/resolver.js';

const read = diagnosticReads.find(r => r.name === 'diagnostic_ratios')!;
const collect = (rows: unknown) => collectDatabase(implementationId(read), {method:'sql',pool:{query:async()=>[rows,[]]}}, {}, 1000);
describe('diagnostic definitions and exact scalar decoding', () => {
  it('preserves SQL NULL ratios instead of healthy defaults', async () => {
    const [row] = await collect([{buffer_hit:null,table_hit:'99.125',key_usage:null}]);
    expect(row.fields).toEqual({buffer_hit:null,table_hit:{encoding:'float64',value:99.125},key_usage:null});
  });
  it('isolates malformed scalars and refuses infinity, booleans and empty strings', async () => {
    for (const bad of [Infinity,NaN,true,'','Infinity','1e999']) {
      const [row]=await collect([{buffer_hit:bad,table_hit:'50',key_usage:0}]);
      expect(row.fields.buffer_hit).toBeUndefined();
      expect(row.fields.table_hit).toEqual({encoding:'float64',value:50});
      expect(row.fields.key_usage).toEqual({encoding:'float64',value:0});
    }
  });
  it('retains uint64 precision while refusing already rounded driver Numbers', async () => {
    const gauge=diagnosticReads.find(r=>r.name==='diagnostic_gauges')!;
    const [row]=await collectDatabase(implementationId(gauge),{method:'sql',pool:{query:async()=>[[{Variable_name:'Threads_running',Value:'9007199254740993'},{Variable_name:'Open_files',Value:9007199254740992}],[]]}},{},1000);
    expect(row.fields.Threads_running).toEqual({encoding:'uint64',value:'9007199254740993'});
    expect(row.fields.Open_files).toBeUndefined();
  });
  it('MAX-237 connection percentage keeps NULL and selects the additive fixed snapshot', async () => {
    const read = diagnosticReads.find(r => r.name === 'connection_utilization')!;
    const transport = (current: unknown, used: unknown) => ({ method: 'sql' as const, pool: {
      query: async (): Promise<[unknown, unknown]> => [[{ current_connections: current, used_percent: used }], []],
    } });
    expect((await collectDatabase(implementationId(read), transport('3', '2.5'), {}, 1000))[0].fields)
      .toEqual({ current_connections: { encoding: 'uint64', value: '3' }, used_percent: { encoding: 'float64', value: 2.5 } });
    expect((await collectDatabase(implementationId(read), transport(null, null), {}, 1000))[0].fields)
      .toEqual({ current_connections: null, used_percent: null });
    const registry = createConfigurationRegistry();
    const releases = registry.list().filter(r => r.package.id === 'mysql-diagnostics');
    const catalog = new RegisteredCapabilityCatalog(registry);
    const connectionVersions = ['1.2.0', '1.2.1'];
    for (const version of connectionVersions) {
      const release = releases.find(r => r.package.version === version)!;
      expect(catalog.autofill({ package: release.package, metric: { id: 'mysql.connections.used_percent', semantic_version: '1.0.0' } }))
        .toMatchObject({ raw_field: 'used_percent', unit: '%', implementation_id: implementationId(read) });
    }
    for (const release of releases) expect(release.package.collectors.some(c => c.implementation_ref === implementationId(read)))
      .toBe(connectionVersions.includes(release.package.version));
  });
  it('every recommended package resolves within its default series budget', () => {
    const registry=createConfigurationRegistry(),at=new Date().toISOString();
    for(const release of registry.list()){
      const p=release.package;
      const attributes=Object.fromEntries(p.applicability.map(a=>[a.attribute,{value:a.values[0],source:'fixture',observed_at:at}]));
      const result=resolvePolicy(registry,{resource:{type:p.resource_type,id:1},package:{id:p.id,version:p.version,digest:p.digest},revision:1,group_id:null,overrides:{}},null,{type:p.resource_type,id:'1',attributes},[],at);
      expect(result.impact.estimated_series_upper_bound).toBeLessThanOrEqual(result.settings.max_series_per_resource);
    }
  });
});

describe('vendor diagnostic packages with driver row fixtures', () => {
  const registry = createConfigurationRegistry();
  const baseTime = Date.parse('2026-11-26T02:00:00.000Z');
  const at = (seconds: number) => new Date(baseTime + seconds * 1000).toISOString();
  const observation = (result: PackageResult, id: string) =>
    result.observations.find(entry => entry.observation.metric.id === id)?.observation;

  function collectVendor(engine: 'oracle' | 'dameng', collectorIds: string[], transport: Transport,
    seconds = 0, states?: PackageExecution['states']) {
    const { id, version, digest } = registry.list().find(release =>
      release.package.id === `${engine}-diagnostics` && release.package.version === '1.2.0')!.package;
    const observed_at = at(seconds);
    return runPackage(registry, { package: { id, version, digest }, credential_ref: 'credential:fixture', overrides: {} }, {
      resource: { type: 'instance', id: '1', attributes: {
        'db.engine': { value: engine, source: 'driver', observed_at },
        'db.version': { value: engine === 'oracle' ? '11.2.0.4.0' : '8.1', source: 'driver', observed_at },
      } },
      binding_id: 'fixture', attempt_id: `fixture-${seconds}`, config_revision: 1,
      observed_at, clock: () => observed_at, collector_ids: collectorIds, evidence: {}, states, resolve: async () => transport,
    });
  }

  it.each([0, null])('preserves Oracle library and buffer cache ratios with driver value %s', async value => {
    const execute = vi.fn(async (sql: string, _timeout: number) => {
      if (sql.includes('FROM V$LIBRARYCACHE') || sql.includes("DECODE(NAME,'physical reads'")) return { rows: [[value]] };
      throw new Error('Unexpected fixture SQL');
    });
    const result = await collectVendor('oracle', ['sga_diagnostics_11_2', 'library_cache_11_2'], bindDatabaseDriver(execute));
    expect(result.attempts.map(attempt => attempt.status)).toEqual(['succeeded', 'succeeded']);
    expect(execute.mock.calls.map(([, timeout]) => timeout)).toEqual([5000, 5000]);
    for (const id of ['oracle.buffer_cache.hit_percent', 'oracle.library_cache.pin_hit_percent']) {
      expect(observation(result, id)).toMatchObject({
        value: value === null ? null : { encoding: 'float64', value },
        quality: { status: value === null ? 'unknown' : 'good' },
      });
    }
  });

  it('collects Dameng array rows and keeps available metrics when optional views fail', async () => {
    let seconds = 0;
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes("WHERE s.NAME = 'sql executed count'")) return { rows: [[String(1000 + seconds * 2), '2026-11-26 01:30:00', 'DM8-fixture']] };
      if (sql.includes("WHERE s.NAME = 'transaction commit count'")) return { rows: [[String(100 + seconds), '2026-11-26 01:30:00', 'DM8-fixture']] };
      if (sql === 'SELECT COUNT(*) FROM V$SESSIONS') return { rows: [[20]] };
      if (sql.includes("FROM V$SESSIONS WHERE STATE='ACTIVE'")) return { rows: [[10]] };
      if (sql.includes('FROM V$MEM_POOL')) {
        if (seconds) throw Object.assign(new Error('Fixture access denied'), { errCode: -551 });
        return { rows: [[37.5]] };
      }
      if (sql.includes('FROM V$BUFFERPOOL')) return { rows: [[seconds ? null : 0]] };
      if (sql.includes('FROM V$DEADLOCK_HISTORY')) return { rows: seconds ? [] : [[0]] };
      throw new Error('Unexpected fixture SQL');
    });
    const transport = vendorCounterTransport('dameng', execute, {}, () => at(seconds));
    const collectors = ['dameng-connections', 'dameng-transactions', 'active_sessions', 'executions',
      'memory_diagnostics', 'buffer_diagnostics', 'deadlock_diagnostics'];
    const first = await collectVendor('dameng', collectors, transport);
    expect(first.attempts).toHaveLength(collectors.length);
    expect(first.attempts.every(attempt => attempt.status === 'succeeded')).toBe(true);
    expect(observation(first, 'dameng.memory_pool.used_percent')?.value).toEqual({ encoding: 'float64', value: 37.5 });
    expect(observation(first, 'dameng.buffer_pool.hit_percent')?.value).toEqual({ encoding: 'float64', value: 0 });
    expect(observation(first, 'dameng.transactions.commit_rate')).toMatchObject({ value: null, quality: { reason: 'counter_baseline' } });

    seconds = 60;
    const second = await collectVendor('dameng', collectors, transport, seconds, first.states);
    expect(second.attempts.filter(attempt => attempt.status === 'failed').map(({ collector_id, error }) => [collector_id, error]))
      .toEqual([['memory_diagnostics', 'permission_denied'], ['deadlock_diagnostics', 'parse_error']]);
    expect(observation(second, 'dameng.memory_pool.used_percent')).toBeUndefined();
    expect(observation(second, 'dameng.deadlock_history.rows')).toBeUndefined();
    expect(observation(second, 'dameng.buffer_pool.hit_percent')).toMatchObject({ value: null, quality: { status: 'unknown' } });
    expect(observation(second, 'dameng.sessions.count')?.value).toEqual({ encoding: 'uint64', value: '20' });
    expect(observation(second, 'dameng.sessions.active')?.value).toEqual({ encoding: 'uint64', value: '10' });
    expect(observation(second, 'dameng.sql.executions_total')?.value).toEqual({ encoding: 'uint64', value: '1120' });
    expect(observation(second, 'dameng.transactions.commit_rate')?.value).toEqual({ encoding: 'float64', value: 1 });
  });
});
