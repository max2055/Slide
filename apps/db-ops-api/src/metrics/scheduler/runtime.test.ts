import type { Pool } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { JobRegistry } from '../../workflows/job-registry.js';
import { MetricSchedulerLifecycle } from './lifecycle.js';
import { assertMetricSchedulerSchema, createMetricSchedulerLifecycle } from './runtime.js';
import { schedulerSchemaProbes } from './runtime-test-support.js';

describe('MAX-521 scheduler startup schema gate', () => {
  it('checks the runtime tables and their key columns, including previously omitted dependencies', async () => {
    const sql = (await schedulerSchemaProbes()).join('\n');
    for (const table of ['metric_schedule_events', 'metric_attempts', 'metric_rollout_resources', 'metric_policy_lock',
      'metric_policy_groups', 'metric_source_checks', 'metric_source_acceptance', 'workflow_jobs',
      'alerts', 'alert_events', 'alert_event_members', 'alert_event_logs', 'maintenance_interval_history',
      'maintenance_event_links', 'notification_channels', 'notification_delivery_states']) {
      expect(sql).toContain(`FROM ${table} LIMIT 0`);
    }
    for (const column of ['next_due_ms', 'job_id', 'capabilities', 'generation', 'package_pin', 'fencing_token', 'logical_reads']) {
      expect(sql).toContain(column);
    }
  });
  it('blocks registration and the first tick on every missing dependency', async () => {
    for (const probe of await schedulerSchemaProbes()) {
      const scheduler = { tick: vi.fn(), register: vi.fn() };
      const pool = { query: async (sql: string) => {
        if (sql === probe) throw new Error('private SQL/credentials');
        return [[{ id: 1 }], []];
      } } as unknown as Pool;
      const lifecycle = new MetricSchedulerLifecycle(scheduler, { enabled: true });
      await expect(lifecycle.start(new JobRegistry(), () => assertMetricSchedulerSchema(pool))).rejects.toThrow(/^METRIC_SCHEMA_NOT_READY$/);
      expect(scheduler.register).not.toHaveBeenCalled(); expect(scheduler.tick).not.toHaveBeenCalled();
      await lifecycle.stop();
    }
  });
  it('requires the policy lock singleton even when all columns exist', async () => {
    const pool = { query: async (sql: string) => [sql.endsWith('LIMIT 0') ? [] : [], []] } as unknown as Pool;
    await expect(assertMetricSchedulerSchema(pool)).rejects.toThrow(/^METRIC_SCHEMA_NOT_READY$/);
  });
});

it.each([true, false])('retires pending scheduled metrics without disabling manual collection policy (%s)', async enabled => {
  vi.stubEnv('METRICS_COLLECTION_ENABLED', String(enabled));
  const pool = { execute: vi.fn(async () => [[], []]), query: vi.fn() };
  const ready = vi.fn(async () => {});
  const registry = new JobRegistry();
  const lifecycle = createMetricSchedulerLifecycle(pool as unknown as Pool, true);
  const base = { id: 'existing-work', attempts: 1, maxAttempts: 3, fencingToken: 1 };
  const manual = { ...base, type: 'metrics.collect_now', payload: {
    resource: { type: 'instance', id: 1 }, revision: 1, request_id: 'ad658f15-9f30-44be-acb0-1ed47b2db2f7',
  } };
  try {
    await lifecycle.start(registry, ready);
    expect(lifecycle.status()).toMatchObject({ enabled: false, running: false, monitoring_cutover: true, manual_collection_enabled: enabled });
    expect(ready).toHaveBeenCalledTimes(enabled ? 1 : 0);
    await registry.execute({ ...base, type: 'metrics.collect', payload: {} });
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.execute).not.toHaveBeenCalled();
    if (enabled) {
      await registry.execute(manual);
      expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('metric_collect_requests'), [manual.payload.request_id]);
    } else await expect(registry.execute(manual)).rejects.toThrow('METRIC_COLLECTION_DISABLED');
  } finally {
    vi.unstubAllEnvs();
    await lifecycle.stop();
  }
});
