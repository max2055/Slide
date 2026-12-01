import { describe, expect, it, vi } from 'vitest';

const { decodeMock } = vi.hoisted(() => ({ decodeMock: vi.fn() }));
vi.mock('../bindings/persistence-codec.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  decodeBindingPayload: decodeMock,
}));

import { configurationReader } from './status-store.js';

describe('configurationReader.evidence fast path', () => {
  it('aggregates template sample_ids directly in SQL and skips metric_rollout/metric_publications joins', async () => {
    decodeMock.mockReturnValue({
      kind: 'template_pending',
      binding: { resource: { type: 'server', id: 9 }, revision: 4 },
      application: { status: 'applied', applied_revision: 4 },
    });
    const executedSql: string[] = [];
    const pool = {
      execute: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes('FROM servers')) return [[{ collection_enabled: 1 }], []];
        if (sql.includes('FROM metric_schedule')) return [[], []];
        if (sql.includes('FROM metric_rollout_resources')) return [[], []];
        if (sql.includes('FROM metric_source_checks')) {
          return [[{ payload: JSON.stringify({ sample_ids: ['obs-1', 'obs-2'], checks: [{ state: 'passed' }] }) }], []];
        }
        if (sql.includes('FROM metric_policy_bindings')) {
          return [[{ payload: '{}' }], []];
        }
        if (sql.includes('FROM metric_observations')) {
          return [[{
            matched: 2,
            first_observed_at: '2026-11-27T00:10:00.000Z',
            last_observed_at: '2026-11-27T00:55:00.000Z',
          }], []];
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      }),
    } as any;

    const evidence = await configurationReader(() => pool).evidence({ type: 'server', id: 9 }, 4);
    expect(evidence.formal).toEqual({
      state: 'available',
      first_observed_at: '2026-11-27T00:10:00.000Z',
      last_observed_at: '2026-11-27T00:55:00.000Z',
      generation: null,
    });
    expect(executedSql.some(sql => sql.includes('metric_publications'))).toBe(false);
    expect(executedSql.some(sql => sql.includes('FROM metric_rollout\n') || sql.includes('FROM metric_rollout '))).toBe(false);
  });

  it('skips metric_publications join when revision is null', async () => {
    const executedSql: string[] = [];
    const pool = {
      execute: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes('FROM servers')) return [[{ collection_enabled: 1 }], []];
        if (sql.includes('FROM metric_rollout_resources')) return [[], []];
        if (sql.includes('FROM metric_rollout')) return [[], []];
        throw new Error(`Unexpected SQL: ${sql}`);
      }),
    } as any;

    const evidence = await configurationReader(() => pool).evidence({ type: 'server', id: 9 }, null);
    expect(evidence.formal.state).toBe('pending');
    expect(evidence.formal.last_observed_at).toBeNull();
    expect(executedSql.some(sql => sql.includes('metric_publications'))).toBe(false);
  });
});
