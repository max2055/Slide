import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolExecutionContext } from '../../types.js';

const hertzbeat = vi.hoisted(() => ({
  readInvestigationMetrics: vi.fn(),
  readInvestigationAlerts: vi.fn(),
  monitoringToolFailure: vi.fn((e: any) => ({ success: false, status: 'error', errorCode: e?.code ?? 'HERTZBEAT_MONITORING_FAILED', error: e?.message ?? 'failed' })),
}));
vi.mock('../../../monitoring/hertzbeat/investigation-monitoring.js', () => hertzbeat);

import { getServerDiagnosticsTool, getServerMetricsTool } from './server_tools.js';

const actor = { userId: 1, username: 'metrics-test', roles: [], permissions: ['servers:view'], instanceScopes: {}, sessionVersion: 0, requestId: 'max404' };
const context = { actor } as ToolExecutionContext;
const fixture = (ids: string[]) => hertzbeat.readInvestigationMetrics.mockResolvedValue({
  status: 'available', source: 'hertzbeat', freshness: '2026-11-12T00:00:00.000Z',
  metrics: ids.map((id, i) => ({ id, value: i })), gaps: [],
});
afterEach(() => vi.clearAllMocks());

describe('MAX-404 server metric tool names', () => {
  it.each(['linux.uptime.seconds', 'host.filesystem.used_bytes', 'a0._', 'cpu-load', `a.${'b'.repeat(126)}`, 'cpu_usage'])('forwards accepted id %s to HertzBeat investigation metrics', async metricName => {
    fixture([metricName]);
    const res = await getServerMetricsTool.handler({ serverId: 3, metricName }, context);
    expect(res.success).toBe(true);
    expect(hertzbeat.readInvestigationMetrics).toHaveBeenCalledWith(actor, { type: 'server', id: 3 }, expect.objectContaining({ ids: [metricName], limit: 100 }));
    expect(res.data).toMatchObject({ status: 'available', metrics: [{ id: metricName, value: 0 }] });
  });

  it.each(['a', `a${'b'.repeat(127)}`])('accepts service syntax %s while preserving downstream rejection', async metricName => {
    hertzbeat.readInvestigationMetrics.mockRejectedValue(Object.assign(new Error('METRIC_REFERENCE_REVIEW_REQUIRED'), { code: 'METRIC_REFERENCE_REVIEW_REQUIRED' }));
    expect(await getServerMetricsTool.handler({ serverId: 3, metricName }, context)).toMatchObject({ success: false, errorCode: 'METRIC_REFERENCE_REVIEW_REQUIRED' });
    expect(hertzbeat.readInvestigationMetrics).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'A', '1abc', '_abc', '.abc', 'cpu load', 'cpu/usage', 'cpu;drop', 'cpu\nusage', '指标', `a${'b'.repeat(128)}`, null, 1, {}, []])('rejects illegal input %j before service access', async metricName => {
    expect(await getServerMetricsTool.handler({ serverId: 3, metricName }, context)).toMatchObject({ success: false, errorCode: 'METRIC_NAME_INVALID' });
    expect(hertzbeat.readInvestigationMetrics).not.toHaveBeenCalled();
  });

  it('bounds defaults, denies missing auth, rejects oversized limits, and checks retention schemas (#1165)', async () => {
    fixture(Array.from({ length: 100 }, (_, i) => `metric_${i}`));
    expect((await getServerMetricsTool.handler({ serverId: 3 }, context)).success).toBe(true);
    expect(hertzbeat.readInvestigationMetrics).toHaveBeenCalledWith(actor, { type: 'server', id: 3 }, expect.objectContaining({ ids: undefined, limit: 100 }));
    hertzbeat.readInvestigationMetrics.mockClear();

    for (const denied of [undefined, { actor: { ...actor, permissions: [] } }]) {
      expect(await getServerMetricsTool.handler({ serverId: 3, metricName: 'linux.uptime.seconds' }, denied as ToolExecutionContext)).toMatchObject({ success: false, errorCode: 'RESOURCE_FORBIDDEN' });
    }
    expect(await getServerMetricsTool.handler({ serverId: 3, maxRows: 101 }, context)).toMatchObject({ success: false, errorCode: 'INVALID_PARAMETER' });
    expect((getServerMetricsTool.parameters.properties as any).range.enum).toEqual(['1h', '6h', '24h', '7d']);
    expect((getServerDiagnosticsTool.parameters.properties as any).refresh).toBeUndefined();
    expect(await getServerMetricsTool.handler({ serverId: 3, range: '30d' }, context)).toMatchObject({ success: false, errorCode: 'HERTZBEAT_RANGE_UNAVAILABLE' });
    expect(hertzbeat.readInvestigationMetrics).not.toHaveBeenCalled();
  });
});
