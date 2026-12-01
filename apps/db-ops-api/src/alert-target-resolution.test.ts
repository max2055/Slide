import { beforeEach, describe, expect, it, vi } from 'vitest';

const execute = vi.fn();
const query = vi.fn();

vi.mock('./db-connection', () => ({
  dbConnection: {
    getPool: () => ({ execute, query }),
    isConnected: () => true,
  },
}));

import { alertDatabaseService, resolveAlertTarget } from './alert-database-service.js';

describe('alert target resolution & contradictory historical rows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves normal instance, server, and network_device targets cleanly', () => {
    expect(resolveAlertTarget({ target_type: 'instance', instance_id: 3, server_id: null, network_device_id: null }))
      .toEqual({ target_type: 'instance', instance_id: 3, server_id: null, network_device_id: null, recovered: false, anomaly: null });
    expect(resolveAlertTarget({ target_type: 'server', instance_id: null, server_id: 5, network_device_id: null }))
      .toEqual({ target_type: 'server', instance_id: null, server_id: 5, network_device_id: null, recovered: false, anomaly: null });
    expect(resolveAlertTarget({ target_type: 'network_device', instance_id: null, server_id: null, network_device_id: 9 }))
      .toEqual({ target_type: 'network_device', instance_id: null, server_id: null, network_device_id: 9, recovered: false, anomaly: null });
  });

  it('unambiguously recovers server row saved with default target_type=instance and omits 实例 #null in DTO', async () => {
    expect(resolveAlertTarget({ target_type: 'instance', instance_id: null, server_id: 1, network_device_id: null }))
      .toEqual({ target_type: 'server', instance_id: null, server_id: 1, network_device_id: null, recovered: true, anomaly: null });

    query.mockResolvedValueOnce([[
      {
        id: 1,
        instance_id: null,
        instance_name: '',
        server_id: 1,
        server_name: 'Qualification server RCA',
        target_type: 'instance',
        network_device_id: null,
        network_device_name: '',
        alert_type: 'availability',
        level: 'critical',
        title: 'Qualification server RCA browser alert',
        message: 'fixture',
        description: null,
        status: 'unread',
        acknowledged_by: null,
        acknowledged_at: null,
        resolved_by: null,
        resolved_at: null,
        assigned_to: null,
        source: null,
        metric_name: 'cpu_usage',
        metric_value: '95',
        threshold_value: '80',
        tags: null,
        created_at: '2026-11-29T00:00:00.000Z',
        updated_at: '2026-11-29T00:00:00.000Z',
      },
      {
        id: 2,
        instance_id: 4,
        instance_name: 'prod-db',
        server_id: 8,
        server_name: 'host-8',
        target_type: 'instance',
        network_device_id: null,
        network_device_name: '',
        alert_type: 'availability',
        level: 'warning',
        title: 'Conflicting target row',
        message: 'both ids set',
        description: null,
        status: 'unread',
        acknowledged_by: null,
        acknowledged_at: null,
        resolved_by: null,
        resolved_at: null,
        assigned_to: null,
        source: null,
        metric_name: null,
        metric_value: null,
        threshold_value: null,
        tags: null,
        created_at: '2026-11-29T00:00:00.000Z',
        updated_at: '2026-11-29T00:00:00.000Z',
      },
      {
        id: 3,
        instance_id: null,
        instance_name: '',
        server_id: null,
        server_name: '',
        target_type: 'instance',
        network_device_id: null,
        network_device_name: '',
        alert_type: 'availability',
        level: 'warning',
        title: 'Missing target row',
        message: 'no target ids',
        description: null,
        status: 'unread',
        acknowledged_by: null,
        acknowledged_at: null,
        resolved_by: null,
        resolved_at: null,
        assigned_to: null,
        source: null,
        metric_name: null,
        metric_value: null,
        threshold_value: null,
        tags: null,
        created_at: '2026-11-29T00:00:00.000Z',
        updated_at: '2026-11-29T00:00:00.000Z',
      },
    ]]);

    const res = await alertDatabaseService.getAlerts();
    // Row 1: unambiguously recovered to server, no "实例 #null"
    expect(res.items[0]).toMatchObject({
      id: 1,
      target_type: 'server',
      server_id: 1,
      server_name: 'Qualification server RCA',
      instance_id: null,
    });
    expect(res.items[0].instance_name).toBeUndefined();
    expect(res.items[0].target_anomaly).toBeUndefined();

    // Row 2: conflicting multi-ref flagged explicitly
    expect(res.items[1]).toMatchObject({
      id: 2,
      target_type: 'unknown',
      target_anomaly: 'TARGET_CONFLICT',
    });

    // Row 3: missing target flagged explicitly, no "实例 #null"
    expect(res.items[2]).toMatchObject({
      id: 3,
      target_type: 'instance',
      target_anomaly: 'TARGET_MISSING',
    });
    expect(res.items[2].instance_name).toBeUndefined();
  });

  it('acknowledges by unambiguous single target reference rather than raw contradictory target_type', async () => {
    execute.mockResolvedValueOnce([{ affectedRows: 1 }]);
    const ok = await alertDatabaseService.acknowledgeAlert(1, 7);
    expect(ok).toEqual({ success: true });
    const [sql] = execute.mock.calls[0] as [string];
    expect(sql).toContain('a.server_id IS NOT NULL AND a.instance_id IS NULL AND a.network_device_id IS NULL');
    expect(sql).toContain('a.instance_id IS NOT NULL AND a.server_id IS NULL AND a.network_device_id IS NULL');
    expect(sql).toContain('a.network_device_id IS NOT NULL AND a.instance_id IS NULL AND a.server_id IS NULL');
  });
});
