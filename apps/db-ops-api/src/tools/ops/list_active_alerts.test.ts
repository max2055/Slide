import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as monitoring from '../../monitoring/hertzbeat/investigation-monitoring.js';
import { listActiveAlertsTool } from './list_active_alerts.js';

const actor = { userId: 7, username: 'operator', roles: ['admin'], permissions: ['*'] } as any;

describe('list_active_alerts HertzBeat boundary scenarios', () => {
  let readAlerts: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    readAlerts = vi.spyOn(monitoring, 'readInvestigationAlerts').mockResolvedValue({
      source: 'hertzbeat', alerts: [], truncated: false, partial: false,
    } as any);
  });

  afterEach(() => vi.restoreAllMocks());

  it('rejects invalid severity and time instead of silently broadening the query', async () => {
    const invalidSeverity = await listActiveAlertsTool.handler({ severity: 'fatal' }, { actor });
    expect(invalidSeverity).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });

    const invalidSince = await listActiveAlertsTool.handler({ since: 'tomorrow-ish' }, { actor });
    expect(invalidSince).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(readAlerts).not.toHaveBeenCalled();
  });

  it('requires an authenticated actor before reading the alert collection', async () => {
    const result = await listActiveAlertsTool.handler({});
    expect(result).toMatchObject({ success: false, errorCode: 'MISSING_ACTOR' });
    expect(readAlerts).not.toHaveBeenCalled();
  });

  it('forwards actor, severity, since and limit directly to readInvestigationAlerts', async () => {
    readAlerts.mockResolvedValueOnce({
      source: 'hertzbeat',
      alerts: [{ id: 1, severity: 'warning', state: 'firing' }],
      truncated: false,
      partial: false,
    } as any);
    const scoped = { ...actor, roles: ['operator'], permissions: ['alert:view'], instanceScopes: { 10: 'read-only' } };
    const result = await listActiveAlertsTool.handler({ severity: 'WARNING', since: '2026-09-08T00:00:00Z', limit: 5 }, { actor: scoped });

    expect(readAlerts).toHaveBeenCalledWith(scoped, {
      activeOnly: true, severity: 'warning', since: Date.parse('2026-09-08T00:00:00Z'), limit: 5,
    });
    expect(result).toMatchObject({ success: true, status: 'success', data: { source: 'hertzbeat', alerts: [{ id: 1 }] } });
  });

  it('marks truncated or partial HertzBeat alert pages as warning', async () => {
    readAlerts.mockResolvedValueOnce({
      source: 'hertzbeat',
      alerts: [{ id: 1, severity: 'critical' }],
      truncated: true,
      partial: false,
    } as any);
    const res = await listActiveAlertsTool.handler({ limit: 1 }, { actor });
    expect(res).toMatchObject({ success: true, status: 'warning', data: { truncated: true, alerts: [{ id: 1 }] } });
  });

  it('reports upstream errors instead of a successful empty collection', async () => {
    readAlerts.mockRejectedValueOnce(new Error('HERTZBEAT_EVENTS_UNAVAILABLE'));
    expect(await listActiveAlertsTool.handler({}, { actor })).toMatchObject({ success: false });
  });

  it.each([0, -1, 101, 1.5])('rejects invalid limit %s before reading alerts', async limit => {
    expect(await listActiveAlertsTool.handler({ limit }, { actor })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(readAlerts).not.toHaveBeenCalled();
  });
});
