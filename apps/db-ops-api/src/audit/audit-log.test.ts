import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  MemoryAuditLogStore, DatabaseAuditLogStore, AuditLogManager,
  memoryAuditLogStore, auditLogManager, auditToolCall, auditPermissionDenied, queryAuditLogs, exportAuditLogs,
} from './audit-log.js';
import type { ApprovalRequest } from '../auth/approval-flow.js';

const mkEntry = (overrides: Record<string, unknown> = {}) => ({
  id: 'audit_test_001', eventType: 'tool_call' as const, level: 'info' as const,
  action: 'db_query', result: 'success' as const, timestamp: Date.now(), ...overrides,
});

const mkReq = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  requestId: 'approval_test', operationName: 'slide_update_config', operationParams: {},
  requesterId: 'user123', requesterRole: 'dba', dangerLevel: 2, createdAt: Date.now(), status: 'pending', ...overrides,
});

describe('MemoryAuditLogStore', () => {
  let store: MemoryAuditLogStore;
  beforeEach(() => { store = new MemoryAuditLogStore(); });

  it('writes entries and emits log:written', async () => {
    const handler = vi.fn();
    store.on('log:written', handler);
    const entry = mkEntry();
    await store.write(entry);
    expect(store.getCount()).toBe(1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(entry);
  });

  describe('query', () => {
    beforeEach(async () => {
      const now = Date.now();
      await store.write(mkEntry({ id: 'audit_001', userId: 'user1', userRole: 'dba', resourceType: 'tool', timestamp: now - 10000 }));
      await store.write(mkEntry({ id: 'audit_002', eventType: 'approval_request', level: 'warning', userId: 'user2', userRole: 'developer', action: 'slide_update_config', resourceType: 'operation', result: 'pending', timestamp: now - 5000 }));
      await store.write(mkEntry({ id: 'audit_003', level: 'error', userId: 'user1', userRole: 'dba', action: 'db_delete', resourceType: 'tool', result: 'failure', errorMessage: 'Permission denied', timestamp: now }));
    });

    it.each([
      ['all logs', {}, 3],
      ['eventType', { eventType: 'tool_call' as const }, 2],
      ['userId', { userId: 'user1' }, 2],
      ['userRole', { userRole: 'dba' as const }, 2],
      ['action', { action: 'db_query' }, 1],
      ['resourceType', { resourceType: 'tool' }, 2],
      ['result', { result: 'failure' as const }, 1],
    ])('filters by %s', async (_label, filter, count) => {
      const result = await store.query(filter);
      expect(result.entries).toHaveLength(count);
      if (Object.keys(filter).length === 0) expect(result.total).toBe(3);
    });

    it('filters by startTime, sorts descending, paginates, and searches generic fields', async () => {
      expect((await store.query({ startTime: Date.now() - 8000 })).entries).toHaveLength(2);
      const { entries } = await store.query({});
      expect(entries[0].timestamp).toBeGreaterThanOrEqual(entries[1].timestamp);
      expect(entries[1].timestamp).toBeGreaterThanOrEqual(entries[2].timestamp);
      expect((await store.query({ limit: 2, offset: 0 })).entries).toHaveLength(2);
      expect((await store.query({ limit: 2, offset: 2 })).entries).toHaveLength(1);

      await store.write(mkEntry({
        id: 'audit_004', eventType: 'system_operation', userId: 'user3', username: 'alice',
        action: 'PATCH /api/users/:id', resourceType: 'users', resourceId: '42',
        details: { route: '/api/users/:id' }, clientIp: '127.0.0.1',
      }));
      for (const search of ['alice', 'users/:id', '127.0.0.1']) {
        expect((await store.query({ search })).entries).toHaveLength(1);
      }
    });
  });

  it('exports JSON and clears entries', async () => {
    await store.write(mkEntry({ id: 'audit_001' }));
    const parsed = JSON.parse(await store.export({}));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].id).toBe('audit_001');
    expect(store.getCount()).toBe(1);
    store.clear();
    expect(store.getCount()).toBe(0);
  });
});

describe('DatabaseAuditLogStore', () => {
  it('persists and queries non-SQL audit entries through audit_log_entries', async () => {
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }]);
    const query = vi.fn().mockResolvedValueOnce([[{ total: 1 }]]).mockResolvedValueOnce([[{
      id: 'audit_1', event_type: 'config_change', level: 'info', user_id: '7', username: 'alice', user_role: 'admin',
      action: 'update_config', resource_type: 'config', resource_id: 'agent_sandbox_enabled',
      details_json: '{"oldValue":false,"newValue":true}', approval_request_id: null, client_ip: '127.0.0.1',
      user_agent: null, result: 'success', error_message: null, timestamp_ms: 1_787_000_000_000,
    }]]);
    const store = new DatabaseAuditLogStore({ execute, query } as any);
    await store.write({
      id: 'audit_1', eventType: 'config_change', level: 'info', userId: '7', username: 'alice', userRole: 'admin',
      action: 'update_config', resourceType: 'config', resourceId: 'agent_sandbox_enabled',
      details: { oldValue: false, newValue: true }, clientIp: '127.0.0.1', result: 'success', timestamp: 1_787_000_000_000,
    });
    const result = await store.query({ eventType: 'config_change' });
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO audit_log_entries'), expect.any(Array));
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM audit_log_entries WHERE event_type = ?'), ['config_change']);
    expect(result).toEqual({
      total: 1,
      entries: [expect.objectContaining({ eventType: 'config_change', resourceId: 'agent_sandbox_enabled', details: { oldValue: false, newValue: true }, result: 'success' })],
    });
  });
});

describe('AuditLogManager', () => {
  let manager: AuditLogManager;
  let store: MemoryAuditLogStore;
  beforeEach(() => { store = new MemoryAuditLogStore(); manager = new AuditLogManager(store); });

  it('logs tool calls, emits events, queries, and exports', async () => {
    const handler = vi.fn();
    manager.on('log:tool_call', handler);
    await manager.logToolCall({ userId: 'user123', username: 'testuser', userRole: 'dba', toolName: 'db_query', toolParams: { query: 'SELECT * FROM users' }, result: 'success', clientIp: '192.168.1.100' });
    expect(handler).toHaveBeenCalledTimes(1);
    const { entries, total } = await manager.query({ userId: 'user123' });
    expect(entries).toHaveLength(1); expect(total).toBe(1);
    expect(entries[0]).toMatchObject({ userId: 'user123', action: 'db_query', result: 'success' });
    expect(JSON.parse(await manager.export({ userId: 'user123' }))).toHaveLength(1);
  });

  it('logs approval request, approved, rejected, and expired lifecycle events', async () => {
    await manager.logApprovalRequest(mkReq({ operationParams: { key: 'value' } }));
    expect((await store.query({ eventType: 'approval_request' })).entries[0]).toMatchObject({ approvalRequestId: 'approval_test', result: 'pending' });
    await manager.logApprovalApproved(mkReq({ status: 'approved', approverId: 'admin123', approverRole: 'admin', approvedAt: Date.now() }), 'admin123', 'admin');
    expect((await store.query({ eventType: 'approval_approved' })).entries[0].userId).toBe('admin123');
    await manager.logApprovalRejected(mkReq({ status: 'rejected' }), 'admin123', 'admin', 'Security concern');
    expect((await store.query({ eventType: 'approval_rejected' })).entries[0]).toMatchObject({ level: 'warning', errorMessage: 'Security concern' });
    await manager.logApprovalExpired(mkReq({ operationName: 'slide_delete_instance', requesterRole: 'developer', dangerLevel: 3, status: 'expired' }));
    expect((await store.query({ eventType: 'approval_expired' })).entries[0].level).toBe('warning');
  });

  it('logs permission denied, user/instance changes, and login/logout events', async () => {
    await manager.logPermissionDenied({ userId: 'user123', username: 'testuser', userRole: 'viewer', action: 'slide_delete_instance', reason: '权限不足', clientIp: '192.168.1.100' });
    expect((await store.query({ eventType: 'permission_denied' })).entries[0]).toMatchObject({ level: 'warning', errorMessage: '权限不足' });

    await manager.logUserChange({ userId: 'admin123', username: 'admin', userRole: 'admin', targetUserId: 'user456', action: 'modify_role', details: { oldRole: 'viewer', newRole: 'dba' } });
    expect((await store.query({ eventType: 'user_change' })).entries[0]).toMatchObject({ resourceId: 'user456', details: { oldRole: 'viewer', newRole: 'dba' } });

    await manager.logInstanceChange({ userId: 'dba123', username: 'dba', userRole: 'dba', targetInstanceId: 'db-001', action: 'update_config', details: { host: '192.168.1.100' } });
    expect((await store.query({ eventType: 'instance_change' })).entries[0].resourceId).toBe('db-001');

    await manager.logLogin({ userId: 'user123', username: 'testuser', userRole: 'dba', success: true, clientIp: '192.168.1.100', userAgent: 'Mozilla/5.0' });
    await manager.logLogin({ userId: 'user123', username: 'testuser', success: false, errorMessage: '密码错误', clientIp: '192.168.1.100' });
    const logins = (await store.query({ eventType: 'login' })).entries;
    expect(logins).toHaveLength(2);
    expect(logins.some(e => e.level === 'info' && e.result === 'success')).toBe(true);
    expect(logins.some(e => e.level === 'warning' && e.result === 'failure')).toBe(true);

    await manager.logLogout({ userId: 'user123', username: 'testuser', clientIp: '192.168.1.100' });
    expect((await store.query({ eventType: 'logout' })).entries[0].level).toBe('info');
  });

  it('logs config changes in memory and authoritative persistent store (success and failure)', async () => {
    await manager.logConfigChange({ userId: 'admin123', username: 'admin', userRole: 'admin', configKey: 'system.name', oldValue: 'Old System', newValue: 'New System', clientIp: '192.168.1.1' });
    expect((await store.query({ eventType: 'config_change' })).entries[0]).toMatchObject({ resourceId: 'system.name', details: { oldValue: 'Old System', newValue: 'New System' } });

    const persistentStore = new MemoryAuditLogStore();
    manager = new AuditLogManager(store, persistentStore);
    await manager.logConfigChange({ userId: '7', configKey: 'agent_sandbox_enabled', oldValue: false, newValue: true });
    expect((await manager.query({ eventType: 'config_change' })).entries[0]).toMatchObject({ resourceId: 'agent_sandbox_enabled', result: 'success' });

    await manager.logConfigChange({ userId: '7', configKey: 'agent_sandbox_enabled', oldValue: false, newValue: true, result: 'failure', errorMessage: 'SANDBOX_CONFIG_UPDATE_FAILED' });
    expect((await manager.query({ eventType: 'config_change', result: 'failure' })).entries[0].errorMessage).toBe('SANDBOX_CONFIG_UPDATE_FAILED');
  });

  it('persists bounded backup access and system operation metadata in the authoritative store', async () => {
    const persistentStore = new MemoryAuditLogStore();
    manager = new AuditLogManager(store, persistentStore);

    await manager.logConfigBackupAccess({ userId: '7', action: 'read_raw', deviceId: 12, backupId: 34, contentSha256: 'a'.repeat(64), sizeBytes: 128 });
    const backup = (await manager.query({ eventType: 'config_backup_access' })).entries;
    expect(backup).toHaveLength(1);
    expect(backup[0]).toMatchObject({
      action: 'config_backup_read_raw', resourceType: 'network_device_config_backup', resourceId: '34',
      result: 'success', details: { deviceId: 12, backupId: 34, contentSha256: 'a'.repeat(64), sizeBytes: 128 },
    });
    expect(JSON.stringify(backup[0])).not.toContain('raw configuration');

    await manager.logSystemOperation({ userId: '7', username: 'alice', method: 'patch', route: '/api/users/:id', statusCode: 403, resourceType: 'users', resourceId: '42', requestId: 'request-1', clientIp: '127.0.0.1' });
    expect((await manager.query({ eventType: 'system_operation' })).entries).toEqual([expect.objectContaining({
      action: 'PATCH /api/users/:id', resourceId: '42', result: 'failure', errorMessage: 'HTTP_403',
      details: { method: 'PATCH', route: '/api/users/:id', statusCode: 403, requestId: 'request-1' },
    })]);
  });
});

describe('singleton helpers', () => {
  beforeEach(() => memoryAuditLogStore.clear());

  it('exposes singletons and convenience audit/query/export functions', async () => {
    expect(auditLogManager).toBeDefined();
    expect(memoryAuditLogStore).toBeDefined();
    await auditToolCall({ userId: 'user123', username: 'testuser', userRole: 'dba', toolName: 'db_query', result: 'success' });
    expect((await queryAuditLogs({ eventType: 'tool_call' })).entries).toHaveLength(1);
    expect((await queryAuditLogs({})).total).toBe(1);
    const json = await exportAuditLogs({});
    expect(typeof json).toBe('string');
    expect(JSON.parse(json)).toHaveLength(1);

    await auditPermissionDenied({ userId: 'user123', username: 'testuser', userRole: 'viewer', action: 'slide_delete_instance', reason: '权限不足' });
    expect((await queryAuditLogs({ eventType: 'permission_denied' })).entries[0].level).toBe('warning');
  });
});

describe('audit memory retention', () => {
  it('keeps only the latest 1000 mirror entries after 10000 durable writes', async () => {
    const mirror = new MemoryAuditLogStore();
    const durable = { write: vi.fn(async () => {}), query: vi.fn(async () => ({ entries: [], total: 10000 })), export: vi.fn(async () => 'durable') };
    const manager = new AuditLogManager(mirror);
    manager.setPersistentStore(durable);
    for (let i = 0; i < 10000; i++) await manager.logSystemOperation({ userId: '7', username: 'alice', method: 'PATCH', route: '/api/users/:id', statusCode: 204, requestId: String(i) });
    expect(durable.write).toHaveBeenCalledTimes(10000);
    expect(mirror.getCount()).toBe(1000);
    const cached = await mirror.query({ limit: 1000 });
    expect(cached.entries.map(row => row.details?.requestId).sort()).toEqual(Array.from({ length: 1000 }, (_, i) => String(i + 9000)).sort());
    expect(await manager.query({})).toEqual({ entries: [], total: 10000 });
    expect(await manager.export({})).toBe('durable');
  });

  it('propagates durable failure, retains a bounded mirror, validates capacities, and clears', async () => {
    const mirror = new MemoryAuditLogStore(2);
    const write = vi.fn(async () => { throw new Error('DB_UNAVAILABLE'); });
    const manager = new AuditLogManager(mirror, { write, query: vi.fn(), export: vi.fn() });
    const event = vi.fn(); manager.on('log:system_operation', event);
    for (let i = 0; i < 5; i++) await expect(manager.logSystemOperation({ userId: '7', username: 'alice', method: 'PATCH', route: '/api/users/:id', statusCode: 204 })).rejects.toThrow('DB_UNAVAILABLE');
    expect(write).toHaveBeenCalledTimes(5); expect(mirror.getCount()).toBe(2); expect(event).not.toHaveBeenCalled();

    for (const capacity of [0, -1, 1.5, Infinity, NaN]) expect(() => new MemoryAuditLogStore(capacity)).toThrow();
    const store = new MemoryAuditLogStore(1);
    await new AuditLogManager(store).logSystemOperation({ userId: '7', username: 'alice', method: 'PATCH', route: '/api/users/:id', statusCode: 204 });
    store.clear(); expect(store.getCount()).toBe(0);
  });
});

describe('audit User-Agent column boundary', () => {
  it.each([512, 513, 1024])('bounds %i-character User-Agent in manager and direct database writes', async length => {
    for (const character of ['a', '中', '😀']) {
      const execute = vi.fn(async (..._args: any[]) => []);
      const database = new DatabaseAuditLogStore({ execute } as any);
      const memory = new MemoryAuditLogStore();
      await new AuditLogManager(memory, database).logSystemOperation({ userId: '7', username: 'alice', method: 'PATCH', route: '/api/users/:id', statusCode: 500, userAgent: character.repeat(length) });
      expect(execute.mock.calls[0][1][12]).toBe(character.repeat(512));
      const entry = (await memory.query({})).entries[0];
      expect(entry.userAgent).toBe(character.repeat(512));
      await database.write({ ...entry, userAgent: character.repeat(length) });
      expect(execute.mock.calls[1][1][12]).toBe(character.repeat(512));
    }
  });
});
