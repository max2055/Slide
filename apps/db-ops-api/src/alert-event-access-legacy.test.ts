import { describe, expect, it, vi, beforeEach } from 'vitest';
import { hasEventResourceAccess } from './alert-event-access.js';
import type { ActorContext } from './auth/actor-context.js';

const mockConn = vi.hoisted(() => ({
  execute: vi.fn(),
  beginTransaction: vi.fn(async () => {}),
  commit: vi.fn(async () => {}),
  rollback: vi.fn(async () => {}),
  release: vi.fn(),
}));
const mockPool = vi.hoisted(() => ({
  execute: vi.fn(),
  getConnection: vi.fn(async () => mockConn),
}));

vi.mock('./db-connection', () => ({ dbConnection: { getPool: () => mockPool } }));
vi.mock('./alert-rca-service', () => ({ alertRCAService: {} }));

import { alertEventService } from './alert-event-service.js';

const makeActor = (overrides: Partial<ActorContext> = {}): ActorContext => ({
  userId: 7,
  username: 'ops-user',
  roles: ['operator'],
  permissions: ['alert:view', 'servers:view', 'network_devices:view'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-test',
  ...overrides,
});

describe('legacy server & network_device event access and note idempotency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('authorizes legacy server and network_device events without episodes and isolates read/write', () => {
    const reader = makeActor({ resourceBoundary: { instanceIds: [], serverIds: [12], networkDeviceIds: [34] } });
    const writer = makeActor({
      permissions: ['alert:view', 'alert:manage', 'servers:view', 'servers:manage', 'network_devices:view'],
      resourceBoundary: { instanceIds: [], serverIds: [12], networkDeviceIds: [34] },
    });

    const serverEvent = { id: 1, instance_id: null, server_id: 12, network_device_id: null };
    const netEvent = { id: 2, instance_id: null, server_id: null, network_device_id: 34 };
    const otherServer = { id: 3, instance_id: null, server_id: 99, network_device_id: null };
    const multiTarget = { id: 4, instance_id: 1, server_id: 12, network_device_id: null };

    expect(hasEventResourceAccess(reader, serverEvent, null, false)).toBe(true);
    expect(hasEventResourceAccess(reader, serverEvent, null, true)).toBe(false);
    expect(hasEventResourceAccess(reader, netEvent, null, false)).toBe(true);
    expect(hasEventResourceAccess(reader, otherServer, null, false)).toBe(false);
    expect(hasEventResourceAccess(reader, multiTarget, null, false)).toBe(false);

    expect(hasEventResourceAccess(writer, serverEvent, null, true)).toBe(true);
    expect(hasEventResourceAccess(writer, netEvent, null, true)).toBe(false);
  });

  it('assigns assigned_to when claiming an event via startInvestigation', async () => {
    mockConn.execute
      .mockResolvedValueOnce([[{ id: 55, status: 'open' }]])
      .mockResolvedValue([{}]);

    const res = await alertEventService.startInvestigation(55, 7);
    expect(res).toEqual({ success: true });

    const updateCall = mockConn.execute.mock.calls.find(([sql]) => String(sql).includes('UPDATE alert_events SET status = ?, assigned_to = ?'));
    expect(updateCall).toBeDefined();
    expect(updateCall![1]).toEqual(['investigating', 7, 55]);
  });

  it('deduplicates repeated note retries with the same Idempotency-Key and rejects conflicting payloads', async () => {
    const details = JSON.stringify({ note: '初次记录', user_id: 7, client_request_id: 'key-1' });
    mockConn.execute
      .mockResolvedValueOnce([[{ id: 55, status: 'open' }]])
      .mockResolvedValueOnce([[{ details }]]);

    const dup = await alertEventService.addHandlerNote(55, '初次记录', 7, 'key-1');
    expect(dup).toEqual({ success: true, deduplicated: true });

    mockConn.execute
      .mockResolvedValueOnce([[{ id: 55, status: 'open' }]])
      .mockResolvedValueOnce([[{ details }]]);

    const conflict = await alertEventService.addHandlerNote(55, '不同内容', 7, 'key-1');
    expect(conflict).toMatchObject({ success: false, conflict: true });
  });
});
